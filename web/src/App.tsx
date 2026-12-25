import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Activity,
  BookOpen,
  Building2,
  Factory,
  FolderKanban,
  GitFork,
  Inbox,
  Kanban,
  Layers,
  LogOut,
  Moon,
  Radio,
  Search,
  Ship,
  Sun,
  Table2,
  Zap,
} from 'lucide-react';
import { CockpitHero } from './components/CockpitHero';
import { StagingBanner } from './components/StagingBanner';
import { Toast, useToast } from './components/Toast';
import {
  buildDecisionPayload,
  getVisibleInboxCards,
  isCardAwaitingDecision,
  ReviewInbox,
} from './components/ReviewInbox';

let commandPalettePromise: Promise<{ default: typeof import('./components/CommandPalette').CommandPalette }> | null = null;
const loadCommandPalette = () =>
  (commandPalettePromise ??= import('./components/CommandPalette')
    .then((m) => ({ default: m.CommandPalette }))
    .catch((err) => {
      commandPalettePromise = null;
      throw err;
    }));

let companyTasksPromise: Promise<{ default: typeof import('./components/CompanyTasksView').CompanyTasksView }> | null = null;
const loadCompanyTasksView = () =>
  (companyTasksPromise ??= import('./components/CompanyTasksView')
    .then((m) => ({ default: m.CompanyTasksView }))
    .catch((err) => {
      companyTasksPromise = null;
      throw err;
    }));

let deliveryBoardPromise: Promise<{ default: typeof import('./components/DeliveryBoard').DeliveryBoard }> | null = null;
const loadDeliveryBoard = () =>
  (deliveryBoardPromise ??= import('./components/DeliveryBoard')
    .then((m) => ({ default: m.DeliveryBoard }))
    .catch((err) => {
      deliveryBoardPromise = null;
      throw err;
    }));

let fleetAndSchedulesPromise: Promise<{ default: typeof import('./components/FleetAndSchedules').FleetAndSchedules }> | null = null;
const loadFleetAndSchedules = () =>
  (fleetAndSchedulesPromise ??= import('./components/FleetAndSchedules')
    .then((m) => ({ default: m.FleetAndSchedules }))
    .catch((err) => {
      fleetAndSchedulesPromise = null;
      throw err;
    }));

let quickCapturePromise: Promise<{ default: typeof import('./components/QuickCaptureModal').QuickCaptureModal }> | null = null;
const loadQuickCaptureModal = () =>
  (quickCapturePromise ??= import('./components/QuickCaptureModal')
    .then((m) => ({ default: m.QuickCaptureModal }))
    .catch((err) => {
      quickCapturePromise = null;
      throw err;
    }));

let standardsPromise: Promise<{ default: typeof import('./components/StandardsAndSettings').StandardsAndSettings }> | null = null;
const loadStandardsAndSettings = () =>
  (standardsPromise ??= import('./components/StandardsAndSettings')
    .then((m) => ({ default: m.StandardsAndSettings }))
    .catch((err) => {
      standardsPromise = null;
      throw err;
    }));

let opsAndFactoryPromise: Promise<{ default: typeof import('./components/OpsAndFactoryView').OpsAndFactoryView }> | null = null;
const loadOpsAndFactoryView = () =>
  (opsAndFactoryPromise ??= import('./components/OpsAndFactoryView')
    .then((m) => ({ default: m.OpsAndFactoryView }))
    .catch((err) => {
      opsAndFactoryPromise = null;
      throw err;
    }));

let shipMatrixPromise: Promise<{ default: typeof import('./components/ShipMatrixView').ShipMatrixView }> | null = null;
const loadShipMatrixView = () =>
  (shipMatrixPromise ??= import('./components/ShipMatrixView')
    .then((m) => ({ default: m.ShipMatrixView }))
    .catch((err) => {
      shipMatrixPromise = null;
      throw err;
    }));

let projectsAndBacklogPromise: Promise<{ default: typeof import('./components/ProjectsAndBacklogView').ProjectsAndBacklogView }> | null = null;
const loadProjectsAndBacklogView = () =>
  (projectsAndBacklogPromise ??= import('./components/ProjectsAndBacklogView')
    .then((m) => ({ default: m.ProjectsAndBacklogView }))
    .catch((err) => {
      projectsAndBacklogPromise = null;
      throw err;
    }));

let graphAndTimelinePromise: Promise<{ default: typeof import('./components/GraphAndTimelineView').GraphAndTimelineView }> | null = null;
const loadGraphAndTimelineView = () =>
  (graphAndTimelinePromise ??= import('./components/GraphAndTimelineView')
    .then((m) => ({ default: m.GraphAndTimelineView }))
    .catch((err) => {
      graphAndTimelinePromise = null;
      throw err;
    }));

let workspaceToolsPromise: Promise<{ default: typeof import('./components/WorkspaceToolsView').WorkspaceToolsView }> | null = null;
const loadWorkspaceToolsView = () =>
  (workspaceToolsPromise ??= import('./components/WorkspaceToolsView')
    .then((m) => ({ default: m.WorkspaceToolsView }))
    .catch((err) => {
      workspaceToolsPromise = null;
      throw err;
    }));

let enterpriseSheetPromise: Promise<{ default: typeof import('./components/EnterpriseSheetView').EnterpriseWorkbook }> | null = null;
const loadEnterpriseSheetView = () =>
  (enterpriseSheetPromise ??= import('./components/EnterpriseSheetView')
    .then((m) => ({ default: m.EnterpriseWorkbook }))
    .catch((err) => {
      enterpriseSheetPromise = null;
      throw err;
    }));

const CommandPalette = lazy(loadCommandPalette);
const EnterpriseSheetView = lazy(loadEnterpriseSheetView);
const CompanyTasksView = lazy(loadCompanyTasksView);
const DeliveryBoard = lazy(loadDeliveryBoard);
const FleetAndSchedules = lazy(loadFleetAndSchedules);
const QuickCaptureModal = lazy(loadQuickCaptureModal);
const StandardsAndSettings = lazy(loadStandardsAndSettings);
const OpsAndFactoryView = lazy(loadOpsAndFactoryView);
const ShipMatrixView = lazy(loadShipMatrixView);
const ProjectsAndBacklogView = lazy(loadProjectsAndBacklogView);
const GraphAndTimelineView = lazy(loadGraphAndTimelineView);
const WorkspaceToolsView = lazy(loadWorkspaceToolsView);

const TAB_PRELOADERS: Partial<Record<SurfaceTab, () => Promise<unknown>>> = {
  enterprise: loadEnterpriseSheetView,
  tasks: loadCompanyTasksView,
  ops: loadOpsAndFactoryView,
  factory: loadOpsAndFactoryView,
  ship: loadShipMatrixView,
  board: loadDeliveryBoard,
  projects: loadProjectsAndBacklogView,
  graph: loadGraphAndTimelineView,
  workspace: loadWorkspaceToolsView,
  fleet: loadFleetAndSchedules,
  standards: loadStandardsAndSettings,
};

export function prefetchTab(id: SurfaceTab) {
  const loader = TAB_PRELOADERS[id];
  if (loader) void loader().catch(() => {});
}

export class ChunkLoadErrorBoundary extends Component<
  { children: ReactNode; label: string },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="surface-panel flex min-h-[220px] flex-col items-center justify-center gap-3 rounded-2xl border px-4 py-8 text-center"
        >
          <p className="text-ink text-sm font-semibold">Couldn't load {this.props.label}.</p>
          <p className="text-ink-muted max-w-sm text-xs">
            A new version may have been deployed. Reload to fetch the latest files.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="btn-secondary inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition hover:opacity-90"
          >
            Reload page
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function TabSkeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className="surface-panel min-h-[320px] flex flex-col items-center justify-center gap-2 rounded-2xl border px-4 py-8 text-xs text-ink-muted"
    >
      <div
        className="h-5 w-5 rounded-full border-2 border-current border-t-transparent animate-spin motion-reduce:animate-none"
        aria-hidden
      />
      <span>{label}</span>
    </div>
  );
}

function ModalLoadingOverlay({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className="fixed right-4 bottom-20 z-50 surface-panel flex items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-medium text-ink shadow-lg md:bottom-6"
    >
      <span
        className="h-3.5 w-3.5 rounded-full border-2 border-current border-t-transparent animate-spin motion-reduce:animate-none"
        aria-hidden
      />
      <span>{label}</span>
    </div>
  );
}
import {
  ApiError,
  getApiErrorMessage,
  mapBoardStatusToEdge,
  mapEdgeCard,
  mapEdgeMessage,
  mapEdgeNote,
  mapEdgePresence,
  SnxwBoardClient,
  unwrapEnvelope,
  type RawCardInput,
  type RawMessageInput,
  type RawNoteInput,
  type RawPresenceInput,
} from './lib/api';
import {
  DEFAULT_CONNECTION_CONFIG,
  DEMO_CARDS,
  DEMO_FACTORY_SUMMARY,
  DEMO_MESSAGES,
  DEMO_NOTES,
  DEMO_OPS_DIGESTS,
  DEMO_OPS_EVENTS,
  DEMO_PRESENCE,
  DEMO_PROJECTS,
  DEMO_SANDBOX_RUNS,
  DEMO_SCHEDULES,
  DEMO_SHIP_REPOS,
  DEMO_STANDARDS,
  DEMO_STANDUP,
  DEMO_TEMPLATES,
  DEMO_WORK_LOGS,
} from './lib/demoData';
import { isOverdue, localToday } from './lib/companyTasks';
import { sanitizeApiBaseUrl } from './lib/security';
import { safeStorageGet, safeStorageSet, THEME_STORAGE_KEY } from './lib/storage';
import { teamApiUrl } from './lib/team';
import { useCompanyTasks } from './lib/useCompanyTasks';
import {
  defaultApiUrl,
  isSnxwboxStaging,
  resolveApiTransportUrl,
  SNXWBOX_API_URL,
  SNXWBOX_OWNER_HANDLE,
  withStagingTitle,
} from './lib/snxwbox';
import type {
  AppStreamStatus,
  Card,
  CardTemplate,
  ClipNotePayload,
  ConnectionConfig,
  CreateCardPayload,
  CreateMessagePayload,
  CreateNotePayload,
  CreateProjectPayload,
  CreateSchedulePayload,
  CreateStandardPayload,
  CreateTemplatePayload,
  CreateWorkLogPayload,
  DecisionPayload,
  DispatchSandboxPayload,
  FactorySummary,
  Note,
  OpsDigest,
  OpsEvent,
  ParsedQuickCapture,
  PatchCardPayload,
  PresenceNode,
  Project,
  SandboxRun,
  SandboxTier,
  Schedule,
  ShipStatusResponse,
  Standard,
  StandupSummary,
  SurfaceTab,
  ThemeMode,
  ThreadMessage,
  UpdateNotePayload,
  UpdateProjectPayload,
  UpsertShipRepoPayload,
  WipCapState,
  WorkLog,
} from './lib/types';

const DEMO_SANDBOX_TIERS: Record<
  SandboxTier,
  Pick<SandboxRun, 'vcpu' | 'memory_mib' | 'disk_mb' | 'max_duration_sec'>
> = {
  lite: { vcpu: 1, memory_mib: 2048, disk_mb: 8000, max_duration_sec: 600 },
  standard: { vcpu: 4, memory_mib: 8192, disk_mb: 20000, max_duration_sec: 900 },
  heavy: { vcpu: 8, memory_mib: 24576, disk_mb: 40000, max_duration_sec: 1200 },
};

const CONFIG_STORAGE_KEY = 'snxwboard.connection.v1';
const TOKEN_SESSION_KEY = 'snxwboard.session.token.v1';

function loadInitialConfig(): ConnectionConfig {
  const raw = safeStorageGet('local', CONFIG_STORAGE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<ConnectionConfig>;
      const safeApi = parsed.apiUrl ? sanitizeApiBaseUrl(parsed.apiUrl) ?? '' : '';
      const safeDaemon = parsed.localDaemonUrl
        ? sanitizeApiBaseUrl(parsed.localDaemonUrl) ?? ''
        : DEFAULT_CONNECTION_CONFIG.localDaemonUrl;
      return {
        apiUrl: safeApi,
        authMode: parsed.authMode === 'cloudflare_access' ? 'cloudflare_access' : 'bearer',
        ownerHandle: parsed.ownerHandle?.trim() || '@owner',
        localDaemonUrl: safeDaemon,
        demoMode: safeApi === '' ? true : Boolean(parsed.demoMode),
      };
    } catch {
    }
  }

  const envApi = (import.meta.env?.VITE_SNXWBOARD_API_URL as string | undefined)?.trim();
  const safeEnvApi = envApi ? sanitizeApiBaseUrl(envApi) : null;
  if (safeEnvApi) {
    return {
      ...DEFAULT_CONNECTION_CONFIG,
      apiUrl: safeEnvApi,
      demoMode: false,
    };
  }
  if (isSnxwboxStaging()) {
    return {
      ...DEFAULT_CONNECTION_CONFIG,
      apiUrl: SNXWBOX_API_URL,
      authMode: 'cloudflare_access',
      ownerHandle: SNXWBOX_OWNER_HANDLE,
      demoMode: false,
    };
  }
  return DEFAULT_CONNECTION_CONFIG;
}

function loadSessionToken(): string {
  return safeStorageGet('session', TOKEN_SESSION_KEY) ?? '';
}

function loadInitialTheme(): ThemeMode {
  const saved = safeStorageGet('local', THEME_STORAGE_KEY);
  return saved === 'light' || saved === 'dark' ? saved : 'dark';
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

export interface AppProps {
  initialConfig?: ConnectionConfig;
  initialToken?: string;
  initialTab?: SurfaceTab;
  onSignOut?: () => Promise<string | null>;
  onSessionCheck?: () => Promise<void>;
}

function upsertById<T extends { id: string }>(prev: T[], item: T, prepend = false): T[] {
  if (prev.some((existing) => existing.id === item.id)) {
    return prev.map((existing) => (existing.id === item.id ? item : existing));
  }
  return prepend ? [item, ...prev] : [...prev, item];
}

const STREAM_STATUS_BADGE: Record<
  AppStreamStatus,
  { badge: string; dot: string; label: string; alwaysShow?: boolean }
> = {
  connected: { badge: 'signal-shipped', dot: 'dot-shipped', label: 'Live SSE' },
  demo: { badge: 'signal-running', dot: 'dot-running', label: 'Demo Mode (sample)' },
  auth_required: {
    badge: 'signal-needs-you',
    dot: 'dot-needs-you animate-pulse',
    label: 'Sign in required',
    alwaysShow: true,
  },
  auth_error: {
    badge: 'signal-failed',
    dot: 'dot-failed',
    label: 'Signed out / token rejected',
    alwaysShow: true,
  },
  connecting: {
    badge: 'signal-needs-you',
    dot: 'dot-needs-you animate-pulse',
    label: 'connecting',
  },
  reconnecting: {
    badge: 'signal-needs-you',
    dot: 'dot-needs-you animate-pulse',
    label: 'reconnecting',
  },
  closed: {
    badge: 'signal-needs-you',
    dot: 'dot-needs-you animate-pulse',
    label: 'closed',
  },
};

const DEMO_DECISION_OUTCOME = {
  approve: { status: 'shipped', edge_status: 'done', toast: 'Card approved and moved to Shipped.' },
  revise: { status: 'ready', edge_status: 'todo', toast: 'Revision feedback dispatched.' },
  revert: { status: 'ready', edge_status: 'ready', toast: 'Card reverted to Ready.' },
} as const;

export function App(props: AppProps) {
  const { initialConfig, initialToken, initialTab, onSignOut, onSessionCheck } = props;
  const [config, setConfig] = useState<ConnectionConfig>(() => initialConfig ?? loadInitialConfig());
  const [sessionToken, setSessionToken] = useState<string>(() => initialToken ?? loadSessionToken());
  const [theme, setTheme] = useState<ThemeMode>(loadInitialTheme);
  const [activeTab, setActiveTab] = useState<SurfaceTab>(initialTab ?? 'inbox');

  const initialIsDemo = config.demoMode || !config.apiUrl.trim();
  const [cards, setCards] = useState<Card[]>(() => (initialIsDemo ? DEMO_CARDS : []));
  const [messages, setMessages] = useState<ThreadMessage[]>(() =>
    initialIsDemo ? DEMO_MESSAGES : [],
  );
  const [presence, setPresence] = useState<PresenceNode[]>(() =>
    initialIsDemo ? DEMO_PRESENCE : [],
  );
  const [standards, setStandards] = useState<Standard[]>(() =>
    initialIsDemo ? DEMO_STANDARDS : [],
  );
  const [schedules, setSchedules] = useState<Schedule[]>(() =>
    initialIsDemo ? DEMO_SCHEDULES : [],
  );
  const [opsEvents, setOpsEvents] = useState<OpsEvent[]>(() =>
    initialIsDemo ? DEMO_OPS_EVENTS : [],
  );
  const [opsDigests, setOpsDigests] = useState<OpsDigest[]>(() =>
    initialIsDemo ? DEMO_OPS_DIGESTS : [],
  );
  const [factorySummary, setFactorySummary] = useState<FactorySummary | null>(() =>
    initialIsDemo ? DEMO_FACTORY_SUMMARY : null,
  );
  const [shipStatus, setShipStatus] = useState<ShipStatusResponse>(() =>
    initialIsDemo
      ? DEMO_SHIP_REPOS
      : { repos: [], counts: { total: 0, ok: 0, stale: 0, never_synced: 0, error: 0 } },
  );
  const [projects, setProjects] = useState<Project[]>(() =>
    initialIsDemo ? DEMO_PROJECTS : [],
  );
  const [notes, setNotes] = useState<Note[]>(() => (initialIsDemo ? DEMO_NOTES : []));
  const [runs, setRuns] = useState<SandboxRun[]>(() => (initialIsDemo ? DEMO_SANDBOX_RUNS : []));
  const [templates, setTemplates] = useState<CardTemplate[]>(() =>
    initialIsDemo ? DEMO_TEMPLATES : [],
  );
  const [workLogs, setWorkLogs] = useState<WorkLog[]>(() =>
    initialIsDemo ? DEMO_WORK_LOGS : [],
  );
  const [totalWorkSeconds, setTotalWorkSeconds] = useState<number>(() =>
    initialIsDemo ? DEMO_WORK_LOGS.reduce((sum, l) => sum + l.duration_sec, 0) : 0,
  );
  const [standup, setStandup] = useState<StandupSummary | null>(() =>
    initialIsDemo ? DEMO_STANDUP : null,
  );
  const [enterpriseRevision, setEnterpriseRevision] = useState(0);
  const [showOtherInboxCards, setShowOtherInboxCards] = useState(false);
  const [selectedInboxCardId, setSelectedInboxCardId] = useState<string | null>(null);
  const [reviseCardId, setReviseCardId] = useState<string | null>(null);
  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [wipCap, setWipCap] = useState<WipCapState | undefined>(undefined);
  const [heroDismissed, setHeroDismissed] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const { toast, showToast, hideToast } = useToast();
  const [streamStatus, setStreamStatus] = useState<AppStreamStatus>(() => {
    if (initialIsDemo) return 'demo';
    if (config.authMode === 'bearer' && !sessionToken.trim()) return 'auth_required';
    return 'connecting';
  });

  const isDemo = config.demoMode || !config.apiUrl.trim();
  const isStaging = isSnxwboxStaging();

  useEffect(() => {
    if (isStaging) document.title = withStagingTitle(document.title);
  }, [isStaging]);

  const client = useMemo(() => {
    if (isDemo) return null;
    try {
      return new SnxwBoardClient({
        baseUrl: resolveApiTransportUrl(config.apiUrl),
        token: sessionToken,
        authMode: config.authMode,
      });
    } catch {
      return null;
    }
  }, [isDemo, config.apiUrl, sessionToken, config.authMode]);

  const companyTasks = useCompanyTasks({
    client,
    enabled: isDemo || config.authMode === 'cloudflare_access' || Boolean(sessionToken.trim()),
    connected: streamStatus === 'connected',
    ownerHandle: config.ownerHandle,
    showToast,
  });
  const onCompanyTasksChange = companyTasks.onRemoteChange;
  const overdueTasks = useMemo(() => {
    const today = localToday();
    return companyTasks.board.tasks.filter((task) => isOverdue(task, today)).length;
  }, [companyTasks.board]);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    safeStorageSet('local', THEME_STORAGE_KEY, theme);
  }, [theme]);

  useEffect(() => {
    if (!client) {
      setStreamStatus('demo');
      setWipCap(undefined);
      setCards(DEMO_CARDS);
      setMessages(DEMO_MESSAGES);
      setPresence(DEMO_PRESENCE);
      setStandards(DEMO_STANDARDS);
      setSchedules(DEMO_SCHEDULES);
      setOpsEvents(DEMO_OPS_EVENTS);
      setOpsDigests(DEMO_OPS_DIGESTS);
      setFactorySummary(DEMO_FACTORY_SUMMARY);
      setShipStatus(DEMO_SHIP_REPOS);
      setProjects(DEMO_PROJECTS);
      setNotes(DEMO_NOTES);
      setRuns(DEMO_SANDBOX_RUNS);
      setTemplates(DEMO_TEMPLATES);
      setWorkLogs(DEMO_WORK_LOGS);
      setTotalWorkSeconds(DEMO_WORK_LOGS.reduce((sum, l) => sum + l.duration_sec, 0));
      setStandup(DEMO_STANDUP);
      return;
    }

    let cancelled = false;
    setWipCap(undefined);
    setCards([]);
    setMessages([]);
    setPresence([]);
    setStandards([]);
    setSchedules([]);
    setOpsEvents([]);
    setOpsDigests([]);
    setFactorySummary(null);
    setShipStatus({ repos: [], counts: { total: 0, ok: 0, stale: 0, never_synced: 0, error: 0 } });
    setProjects([]);
    setNotes([]);
    setRuns([]);
    setTemplates([]);
    setWorkLogs([]);
    setTotalWorkSeconds(0);
    setStandup(null);

    const hasToken = sessionToken.trim().length > 0;
    if (config.authMode === 'bearer' && !hasToken) {
      setStreamStatus('auth_required');
      return;
    }

    setStreamStatus('connecting');

    void Promise.all([
      client.getCardsWithMeta(),
      client.getPresence(),
      client.getStandards(),
      client.getSchedules(),
    ])
      .then(([cardRes, nextPresence, nextStandards, nextSchedules]) => {
        if (cancelled) return;
        setCards(cardRes.cards);
        setWipCap(cardRes.wip_cap);
        setPresence(nextPresence);
        setStandards(nextStandards);
        setSchedules(nextSchedules);
        void Promise.allSettled([
          client.getOpsEvents({ limit: 80 }),
          client.getOpsDigests(20),
          client.getOpsSummary(24),
          client.getShipStatus(),
          client.getProjects(),
          client.getNotes(),
          client.getTemplates(),
          client.getWorkLogs(),
          client.getStandup(24),
          client.listRuns({ limit: 100 }),
        ]).then((settled) => {
          if (cancelled) return;
          if (settled[0].status === 'fulfilled' && Array.isArray(settled[0].value)) setOpsEvents(settled[0].value);
          if (settled[1].status === 'fulfilled' && Array.isArray(settled[1].value)) setOpsDigests(settled[1].value);
          if (settled[2].status === 'fulfilled' && settled[2].value) setFactorySummary(settled[2].value);
          if (settled[3].status === 'fulfilled' && settled[3].value?.counts) setShipStatus(settled[3].value);
          if (settled[4].status === 'fulfilled' && Array.isArray(settled[4].value)) setProjects(settled[4].value);
          if (settled[5].status === 'fulfilled' && Array.isArray(settled[5].value)) setNotes(settled[5].value);
          if (settled[6].status === 'fulfilled' && Array.isArray(settled[6].value)) setTemplates(settled[6].value);
          if (settled[7].status === 'fulfilled' && Array.isArray(settled[7].value?.work_logs)) {
            setWorkLogs(settled[7].value.work_logs);
            setTotalWorkSeconds(settled[7].value.total_seconds);
          }
          if (settled[8].status === 'fulfilled' && settled[8].value) setStandup(settled[8].value);
          if (settled[9].status === 'fulfilled' && Array.isArray(settled[9].value)) setRuns(settled[9].value);
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          if (config.authMode === 'bearer' && !hasToken) {
            setStreamStatus('auth_required');
          } else if (hasToken) {
            setStreamStatus('auth_error');
            showToast('Signed out / token rejected. Check your credentials in Settings.');
          } else {
            setStreamStatus('auth_required');
            showToast('Sign in required. Connect with your credentials in Settings.');
          }
        } else {
          setStreamStatus('closed');
          showToast('Could not reach edge API. Verify URL, token, and CORS settings.');
        }
      });

    const sub = client.subscribeInboxStream({
      handle: config.ownerHandle || '@owner',
      onStatusChange: (status) => {
        if (cancelled) return;
        setStreamStatus(status);
        if (status === 'auth_error' || status === 'connected') void onSessionCheck?.();
      },
      onError: (err) => {
        if (
          !cancelled &&
          err instanceof ApiError &&
          (err.status === 401 || err.status === 403)
        ) {
          if (hasToken) {
            setStreamStatus('auth_error');
            showToast('Signed out / token rejected. Update credentials in Settings.');
          } else {
            setStreamStatus('auth_required');
          }
        }
      },
      onEvent: (evt) => {
        try {
          if (evt.event === 'card') {
            const incoming = mapEdgeCard(unwrapEnvelope<RawCardInput>(JSON.parse(evt.data), 'card'));
            setCards((prev) => upsertById(prev, incoming, true));
          } else if (evt.event === 'message') {
            const incoming = mapEdgeMessage(
              unwrapEnvelope<RawMessageInput>(JSON.parse(evt.data), 'message'),
            );
            setMessages((prev) => upsertById(prev, incoming));
          } else if (evt.event === 'presence') {
            const parsed = JSON.parse(evt.data) as
              | RawPresenceInput
              | RawPresenceInput[]
              | { presence: RawPresenceInput | RawPresenceInput[] };
            const unwrapped =
              !Array.isArray(parsed) &&
              parsed !== null &&
              typeof parsed === 'object' &&
              'presence' in parsed
                ? parsed.presence
                : parsed;
            if (Array.isArray(unwrapped)) {
              setPresence(unwrapped.map(mapEdgePresence));
            } else {
              const incoming = mapEdgePresence(unwrapped);
              setPresence((prev) => upsertById(prev, incoming));
            }
          } else if (evt.event === 'sandbox_run') {
            const incoming = unwrapEnvelope<SandboxRun>(JSON.parse(evt.data), 'run');
            setRuns((prev) => upsertById(prev, incoming, true));
          } else if (evt.event === 'note') {
            const incoming = mapEdgeNote(unwrapEnvelope<RawNoteInput>(JSON.parse(evt.data), 'note'));
            setNotes((prev) => upsertById(prev, incoming, true));
          } else if (evt.event === 'company_tasks') {
            onCompanyTasksChange();
          } else if (evt.event === 'ops') {
            void client.getOpsEvents({ limit: 80 }).then((next) => {
              if (!cancelled) setOpsEvents(next);
            }).catch(() => {});
            void client.getOpsSummary(24).then((next) => {
              if (!cancelled) setFactorySummary(next);
            }).catch(() => {});
          } else if (evt.event === 'ops_digest') {
            void client.getOpsDigests(20).then((next) => {
              if (!cancelled) setOpsDigests(next);
            }).catch(() => {});
          } else if (evt.event === 'ship_update') {
            void client.getShipStatus().then((next) => {
              if (!cancelled) setShipStatus(next);
            }).catch(() => {});
          } else if (evt.event === 'enterprise_update') {
            setEnterpriseRevision((n) => n + 1);
          }
        } catch {
        }
      },
    });

    return () => {
      cancelled = true;
      sub.close();
    };
  }, [client, config.ownerHandle, config.authMode, sessionToken, showToast, onCompanyTasksChange, onSessionCheck]);

  const needsYouCards = useMemo(
    () => cards.filter(isCardAwaitingDecision),
    [cards],
  );

  const visibleInboxCards = useMemo(
    () => getVisibleInboxCards(cards, showOtherInboxCards),
    [cards, showOtherInboxCards],
  );

  const activeInboxCardId = useMemo(() => {
    if (selectedInboxCardId && visibleInboxCards.some((c) => c.id === selectedInboxCardId)) {
      return selectedInboxCardId;
    }
    return visibleInboxCards[0]?.id ?? null;
  }, [selectedInboxCardId, visibleInboxCards]);

  const handleDecision = useCallback(
    async (cardId: string, payload: DecisionPayload) => {
      if (busyCardId) return;
      setBusyCardId(cardId);
      try {
        if (client) {
          const res = await client.decideCard(cardId, payload);
          setCards((prev) => prev.map((c) => (c.id === cardId ? res.card : c)));
          if (res.promoted_standard) {
            const promoted = res.promoted_standard;
            setStandards((prev) =>
              prev.some((s) => s.id === promoted.id) ? prev : [promoted, ...prev],
            );
          }
        } else {
          setCards((prev) =>
            prev.map((c) =>
              c.id === cardId
                ? {
                    ...c,
                    status: DEMO_DECISION_OUTCOME[payload.action].status,
                    edge_status: DEMO_DECISION_OUTCOME[payload.action].edge_status,
                    lease_agent: null,
                    lease_expires_at: null,
                    version: c.version + 1,
                    updated_at: new Date().toISOString(),
                  }
                : c,
            ),
          );
          if (payload.action === 'revise' && payload.feedback) {
            const targetCard = cards.find((c) => c.id === cardId);
            setMessages((prev) => [
              ...prev,
              {
                id: `msg_demo_${Date.now()}`,
                card_id: cardId,
                from_handle: config.ownerHandle,
                to_handle: targetCard?.lease_agent ?? targetCard?.assignee_handle ?? '@builder-1',
                command: 'decision:revise',
                body: payload.feedback!,
                status: 'unread',
                created_at: new Date().toISOString(),
              },
            ]);
          }
          if (payload.promote_to_standard && payload.standard_title) {
            const id = `std_demo_${Date.now()}`;
            setStandards((prev) => [
              {
                id,
                uri: `snxw://standards/${id}`,
                title: payload.standard_title!,
                category: 'promoted',
                tags: [`card:${cardId}`],
                status: 'active',
                body: payload.feedback ?? payload.standard_title!,
                source_card_id: cardId,
                created_by: config.ownerHandle,
                updated_at: new Date().toISOString(),
              },
              ...prev,
            ]);
          }
        }

        const label =
          payload.action === 'revise' && payload.promote_to_standard
            ? 'Revision sent and promoted to snxw://standards.'
            : DEMO_DECISION_OUTCOME[payload.action].toast;
        showToast(label);
      } catch (err: unknown) {
        if (err instanceof ApiError) {
          showToast(`Decision failed (${err.status}). Check card state and permissions.`);
        } else {
          showToast('Decision request failed.');
        }
      } finally {
        setBusyCardId(null);
      }
    },
    [busyCardId, cards, client, config.ownerHandle, showToast],
  );

  const handleSnooze = useCallback(
    async (cardId: string, durationMinutes: number | null) => {
      if (busyCardId) return;
      setBusyCardId(cardId);
      try {
        if (client) {
          const updated = await client.snoozeCard(cardId, durationMinutes);
          setCards((prev) => prev.map((c) => (c.id === cardId ? updated : c)));
        } else {
          const snoozedUntil =
            durationMinutes === null || durationMinutes <= 0
              ? null
              : new Date(Date.now() + durationMinutes * 60_000).toISOString();
          setCards((prev) =>
            prev.map((c) =>
              c.id === cardId
                ? { ...c, snoozed_until: snoozedUntil, version: c.version + 1 }
                : c,
            ),
          );
        }
        showToast(
          durationMinutes === null || durationMinutes <= 0
            ? 'Card returned to Review Inbox.'
            : 'Card snoozed for 2h.',
        );
      } catch {
        showToast('Failed to update snooze state.');
      } finally {
        setBusyCardId(null);
      }
    },
    [busyCardId, client, showToast],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
        return;
      }

      if (e.key === 'Escape') {
        if (paletteOpen) setPaletteOpen(false);
        else if (captureOpen) setCaptureOpen(false);
        else if (reviseCardId) setReviseCardId(null);
        return;
      }

      if (isTypingTarget(e.target) || paletteOpen || captureOpen) return;

      if (e.key === '/') {
        e.preventDefault();
        setPaletteOpen(true);
      } else if (e.key === 'q' || e.key === 'Q') {
        e.preventDefault();
        setCaptureOpen(true);
      } else if (activeTab === 'inbox' && visibleInboxCards.length > 0) {
        const currentIdx = visibleInboxCards.findIndex((c) => c.id === activeInboxCardId);
        const currentCard = currentIdx >= 0 ? visibleInboxCards[currentIdx] : undefined;
        if (!currentCard) return;

        if (e.key === 'j') {
          e.preventDefault();
          const nextCard = visibleInboxCards[Math.min(currentIdx + 1, visibleInboxCards.length - 1)];
          if (nextCard) setSelectedInboxCardId(nextCard.id);
        } else if (e.key === 'k') {
          e.preventDefault();
          const prevCard = visibleInboxCards[Math.max(currentIdx - 1, 0)];
          if (prevCard) setSelectedInboxCardId(prevCard.id);
        } else if (e.key === 'a' || e.key === 'f' || e.key === 'u' || e.key === 'z') {
          e.preventDefault();
          if (busyCardId) return;
          if (!isCardAwaitingDecision(currentCard)) {
            showToast(
              `Selected card "${currentCard.title}" is not awaiting a decision (${currentCard.edge_status}).`,
            );
            return;
          }
          if (e.key === 'a') {
            void handleDecision(currentCard.id, buildDecisionPayload('approve'));
          } else if (e.key === 'f') {
            setReviseCardId(currentCard.id);
          } else if (e.key === 'z') {
            void handleSnooze(currentCard.id, 120);
          } else if (e.key === 'u') {
            void handleDecision(currentCard.id, buildDecisionPayload('revert'));
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeInboxCardId,
    activeTab,
    busyCardId,
    captureOpen,
    handleDecision,
    handleSnooze,
    paletteOpen,
    reviseCardId,
    showToast,
    visibleInboxCards,
  ]);

  const handleCreateCard = async (payload: CreateCardPayload) => {
    try {
      if (client) {
        const created = await client.createCard(payload);
        setCards((prev) => upsertById(prev, created, true));
      } else {
        const now = new Date().toISOString();
        const edgeStatus = mapBoardStatusToEdge(payload.status);
        const created = mapEdgeCard({
          id: `card_demo_${Date.now()}`,
          title: payload.title,
          description: payload.summary ?? '',
          repo: payload.repo ?? '',
          branch: payload.branch ?? '',
          status: edgeStatus,
          assignee: payload.assignee_handle ?? '@builder-1',
          lease_agent: payload.lease_agent ?? null,
          version: 1,
          created_by: config.ownerHandle,
          created_at: now,
          updated_at: now,
        });
        setCards((prev) => [created, ...prev]);
      }
      showToast(`Card created for ${payload.assignee_handle ?? '@builder-1'}.`);
    } catch {
      showToast('Failed to create card.');
    }
  };

  const handlePostMessage = async (payload: CreateMessagePayload) => {
    try {
      if (client) {
        const created = await client.postMessage(payload);
        setMessages((prev) => upsertById(prev, created));
      } else {
        setMessages((prev) => [
          ...prev,
          {
            id: `msg_demo_${Date.now()}`,
            ...payload,
            status: 'unread',
            created_at: new Date().toISOString(),
          },
        ]);
      }
      showToast(`Dispatched to ${payload.to_handle}.`);
    } catch {
      showToast('Failed to send message.');
    }
  };

  const handleQuickCaptureSubmit = async (parsed: ParsedQuickCapture, repo: string) => {
    if (parsed.isCardCreation) {
      const slug = parsed.body
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .slice(0, 28)
        .replace(/^-|-$/g, '');
      await handleCreateCard({
        title: parsed.body,
        repo,
        branch: `feat/${slug || 'task'}`,
        assignee_handle: parsed.toHandle,
        status: parsed.command === '/build' ? 'running' : 'ready',
      });
    }
    await handlePostMessage({
      from_handle: config.ownerHandle,
      to_handle: parsed.toHandle,
      command: parsed.command,
      body: parsed.body,
    });
  };

  const handleCreateStandard = async (payload: CreateStandardPayload) => {
    try {
      if (client) {
        const created = await client.createStandard(payload);
        setStandards((prev) => [created, ...prev]);
      } else {
        const id = `std_demo_${Date.now()}`;
        const tag = payload.category?.trim().toLowerCase() || 'general';
        setStandards((prev) => [
          {
            id,
            uri: `snxw://standards/${id}`,
            title: payload.title,
            category: tag,
            tags: [tag],
            status: 'active',
            body: payload.body,
            created_by: config.ownerHandle,
            updated_at: new Date().toISOString(),
          },
          ...prev,
        ]);
      }
      showToast('Standard saved.');
    } catch {
      showToast('Failed to save standard.');
    }
  };

  const handleCreateSchedule = async (payload: CreateSchedulePayload) => {
    try {
      if (client) {
        const created = await client.createSchedule(payload);
        setSchedules((prev) => [created, ...prev]);
      } else {
        setSchedules((prev) => [
          {
            id: `sch_demo_${Date.now()}`,
            name: payload.name || payload.cron,
            cron: payload.cron,
            from_handle: config.ownerHandle,
            to_handle: payload.to_handle,
            command: payload.command,
            body: payload.body,
            enabled: true,
          },
          ...prev,
        ]);
      }
      showToast(`Schedule "${payload.name || payload.cron}" added.`);
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 400) {
        showToast('Schedule rejected (400). Verify 5-field UTC cron and registered handle.');
      } else {
        showToast('Failed to add schedule.');
      }
    }
  };

  const handleDeleteSchedule = async (scheduleId: string) => {
    try {
      if (client) {
        await client.deleteSchedule(scheduleId);
      }
      setSchedules((prev) => prev.filter((s) => s.id !== scheduleId));
      showToast('Schedule deleted.');
    } catch {
      showToast('Failed to delete schedule.');
    }
  };

  const handleSaveConfig = (next: ConnectionConfig, newToken?: string) => {
    setConfig(next);
    safeStorageSet('local', CONFIG_STORAGE_KEY, JSON.stringify(next));
    if (newToken !== undefined) {
      setSessionToken(newToken);
      safeStorageSet('session', TOKEN_SESSION_KEY, newToken);
    }
    showToast(next.demoMode || !next.apiUrl ? 'Demo Mode active.' : 'Connected to edge API.');
  };

  const handleClearToken = () => {
    setSessionToken('');
    safeStorageSet('session', TOKEN_SESSION_KEY, null);
    showToast('Session token cleared.');
  };

  const handleResetDemo = () => {
    setCards(DEMO_CARDS);
    setMessages(DEMO_MESSAGES);
    setPresence(DEMO_PRESENCE);
    setStandards(DEMO_STANDARDS);
    setSchedules(DEMO_SCHEDULES);
    setOpsEvents(DEMO_OPS_EVENTS);
    setOpsDigests(DEMO_OPS_DIGESTS);
    setFactorySummary(DEMO_FACTORY_SUMMARY);
    setShipStatus(DEMO_SHIP_REPOS);
    setProjects(DEMO_PROJECTS);
    setNotes(DEMO_NOTES);
    setRuns(DEMO_SANDBOX_RUNS);
    setTemplates(DEMO_TEMPLATES);
    setWorkLogs(DEMO_WORK_LOGS);
    setTotalWorkSeconds(DEMO_WORK_LOGS.reduce((sum, l) => sum + l.duration_sec, 0));
    setStandup(DEMO_STANDUP);
    handleClearToken();
    handleSaveConfig(DEFAULT_CONNECTION_CONFIG);
  };

  const handleRefreshOps = async (windowHours = 24) => {
    if (!client) return;
    try {
      const [events, digests, summary] = await Promise.all([
        client.getOpsEvents({ limit: 80 }),
        client.getOpsDigests(20),
        client.getOpsSummary(windowHours),
      ]);
      setOpsEvents(events);
      setOpsDigests(digests);
      setFactorySummary(summary);
    } catch {
      showToast('Failed to refresh ops telemetry.');
    }
  };

  const handleUpsertShipRepo = async (payload: UpsertShipRepoPayload) => {
    try {
      if (client) {
        await client.upsertShipRepo(payload);
        setShipStatus(await client.getShipStatus());
      } else {
        const now = new Date().toISOString();
        setShipStatus((prev) => {
          const exists = prev.repos.some((r) => r.repo === payload.repo);
          const nextRow = {
            repo: payload.repo,
            product: payload.product ?? null,
            deploy_target: payload.deploy_target ?? null,
            default_branch: payload.default_branch ?? 'main',
            last_commit_sha: null,
            last_commit_msg: null,
            last_deploy_status: null,
            last_event_at: null,
            last_error: null,
            open_prs: 0,
            failing_checks: 0,
            state: 'never-synced' as const,
            age_minutes: null,
            updated_at: now,
          };
          const repos = exists
            ? prev.repos.map((r) => (r.repo === payload.repo ? { ...r, ...nextRow } : r))
            : [nextRow, ...prev.repos];
          return {
            repos,
            counts: {
              total: repos.length,
              ok: repos.filter((r) => r.state === 'ok').length,
              stale: repos.filter((r) => r.state === 'stale').length,
              never_synced: repos.filter((r) => r.state === 'never-synced').length,
              error: repos.filter((r) => r.state === 'error').length,
            },
          };
        });
      }
      showToast(`Tracked ${payload.repo}.`);
    } catch {
      showToast('Failed to save tracked repo.');
    }
  };

  const handleDeleteShipRepo = async (repo: string) => {
    try {
      if (client) {
        await client.deleteShipRepo(repo);
        setShipStatus(await client.getShipStatus());
      } else {
        setShipStatus((prev) => {
          const repos = prev.repos.filter((r) => r.repo !== repo);
          return {
            repos,
            counts: {
              total: repos.length,
              ok: repos.filter((r) => r.state === 'ok').length,
              stale: repos.filter((r) => r.state === 'stale').length,
              never_synced: repos.filter((r) => r.state === 'never-synced').length,
              error: repos.filter((r) => r.state === 'error').length,
            },
          };
        });
      }
      showToast(`Removed ${repo}.`);
    } catch {
      showToast('Failed to remove tracked repo.');
    }
  };

  const handlePatchCard = async (cardId: string, payload: PatchCardPayload) => {
    try {
      if (client) {
        const updated = await client.patchCard(cardId, payload);
        setCards((prev) => prev.map((c) => (c.id === cardId ? updated : c)));
      } else {
        setCards((prev) =>
          prev.map((c) =>
            c.id === cardId
              ? {
                  ...c,
                  ...(payload.status
                    ? {
                        edge_status: mapBoardStatusToEdge(payload.status),
                        status: payload.status === 'ready' || payload.status === 'todo' || payload.status === 'triage' ? 'ready' : c.status,
                      }
                    : {}),
                  ...(payload.priority ? { priority: payload.priority } : {}),
                  ...(payload.project_id !== undefined ? { project_id: payload.project_id } : {}),
                  version: c.version + 1,
                  updated_at: new Date().toISOString(),
                }
              : c,
          ),
        );
      }
      showToast('Card updated.');
    } catch {
      showToast('Failed to update card.');
    }
  };

  const handleCreateProject = async (payload: CreateProjectPayload) => {
    try {
      if (client) {
        const created = await client.createProject(payload);
        setProjects((prev) => [created, ...prev]);
      } else {
        const now = new Date().toISOString();
        setProjects((prev) => [
          {
            id: `prj_demo_${Date.now()}`,
            slug: payload.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
            name: payload.name,
            repo: payload.repo ?? null,
            description: payload.description ?? null,
            status: payload.status ?? 'active',
            color: payload.color ?? '#3D6BFF',
            target_date: payload.target_date ?? null,
            created_by: config.ownerHandle,
            created_at: now,
            updated_at: now,
            counts: { total: 0, done: 0, running: 0, blocked: 0, review: 0 },
          },
          ...prev,
        ]);
      }
      showToast(`Project "${payload.name}" created.`);
    } catch {
      showToast('Failed to create project.');
    }
  };

  const handleUpdateProject = async (id: string, payload: UpdateProjectPayload) => {
    try {
      if (client) {
        await client.updateProject(id, payload);
        setProjects(await client.getProjects());
      } else {
        setProjects((prev) =>
          prev.map((p) => (p.id === id ? { ...p, ...payload, updated_at: new Date().toISOString() } : p)),
        );
      }
      showToast('Project updated.');
    } catch {
      showToast('Failed to update project.');
    }
  };

  const handleDeleteProject = async (id: string) => {
    try {
      if (client) await client.deleteProject(id);
      setProjects((prev) => prev.filter((p) => p.id !== id));
      showToast('Project deleted.');
    } catch {
      showToast('Failed to delete project.');
    }
  };

  const handleCreateNote = async (payload: CreateNotePayload) => {
    try {
      if (client) {
        const created = await client.createNote(payload);
        setNotes((prev) => [created, ...prev]);
      } else {
        const now = new Date().toISOString();
        setNotes((prev) => [
          {
            id: `note_demo_${Date.now()}`,
            project_id: payload.project_id ?? null,
            card_id: payload.card_id ?? null,
            title: payload.title,
            body: payload.body ?? '',
            tags_list: payload.tags ?? [],
            pinned: Boolean(payload.pinned),
            created_by: config.ownerHandle,
            created_at: now,
            updated_at: now,
          },
          ...prev,
        ]);
      }
      showToast('Note saved.');
    } catch {
      showToast('Failed to save note.');
    }
  };

  const handleClipNote = async (payload: ClipNotePayload): Promise<boolean> => {
    try {
      if (client) {
        const { note } = await client.clipNote(payload);
        setNotes((prev) => upsertById(prev, note, true));
        showToast(`Clipped "${note.title}".`);
        return true;
      }
      const parsed = URL.canParse(payload.url) ? new URL(payload.url) : null;
      if (parsed?.protocol !== 'https:') {
        showToast('Enter a public https:// URL.');
        return false;
      }
      const now = new Date().toISOString();
      setNotes((prev) => [
        {
          id: `note_demo_${Date.now()}`,
          project_id: payload.project_id ?? null,
          card_id: payload.card_id ?? null,
          title: `Clip from ${parsed.hostname}`,
          body: `Source: ${parsed.toString()}\n\nSample clip. Connect a board to extract the article text.`,
          tags_list: [...new Set(['web-clip', ...(payload.tags ?? [])])],
          pinned: Boolean(payload.pinned),
          created_by: config.ownerHandle,
          created_at: now,
          updated_at: now,
        },
        ...prev,
      ]);
      showToast('Sample clip added.');
      return true;
    } catch (err: unknown) {
      showToast(getApiErrorMessage(err) ?? 'Could not clip that page.');
      return false;
    }
  };

  const handleDispatchCard = async (cardId: string, payload: DispatchSandboxPayload) => {
    try {
      if (client) {
        const { run, card } = await client.dispatchCard(cardId, payload);
        setRuns((prev) => upsertById(prev, run, true));
        setCards((prev) => upsertById(prev, card, true));
        showToast('Sandbox started.');
        return;
      }
      const now = new Date().toISOString();
      const tier = payload.tier ?? 'standard';
      const agent = payload.agent ?? 'opencode';
      const id = `run_demo_${Date.now()}`;
      setRuns((prev) => [
        {
          id,
          card_id: cardId,
          actor: config.ownerHandle,
          agent,
          repo: payload.repo ?? null,
          branch: payload.branch ?? null,
          tier,
          ...DEMO_SANDBOX_TIERS[tier],
          status: 'running',
          sandbox_id: id,
          prompt: payload.prompt ?? '',
          summary: 'Simulated in Demo Mode. No container was started.',
          diff_excerpt: null,
          exit_code: null,
          error: null,
          started_at: now,
          finished_at: null,
          updated_at: now,
        },
        ...prev,
      ]);
      setCards((prev) =>
        prev.map((c) =>
          c.id === cardId
            ? {
                ...c,
                status: 'running',
                edge_status: 'running',
                lease_agent: `@sandbox-${agent}`,
                version: c.version + 1,
                updated_at: now,
              }
            : c,
        ),
      );
      showToast('Simulated sandbox started.');
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 501) {
        showToast('No sandbox runner is configured for this board. See sandbox setup in the README.');
      } else {
        showToast(getApiErrorMessage(err) ?? 'Could not start the sandbox.');
      }
    }
  };

  const handleStopRun = async (runId: string) => {
    try {
      if (client) {
        const { run, card } = await client.stopRun(runId);
        setRuns((prev) => upsertById(prev, run, true));
        if (card) setCards((prev) => upsertById(prev, card, true));
      } else {
        const now = new Date().toISOString();
        const cardId = runs.find((run) => run.id === runId)?.card_id;
        setRuns((prev) =>
          prev.map((run) =>
            run.id === runId ? { ...run, status: 'stopped', finished_at: now, updated_at: now } : run,
          ),
        );
        setCards((prev) =>
          prev.map((c) =>
            c.id === cardId
              ? {
                  ...c,
                  status: 'ready',
                  edge_status: 'ready',
                  lease_agent: null,
                  lease_expires_at: null,
                  version: c.version + 1,
                  updated_at: now,
                }
              : c,
          ),
        );
      }
      showToast('Sandbox stopped.');
    } catch (err: unknown) {
      showToast(getApiErrorMessage(err) ?? 'Could not stop the sandbox.');
    }
  };

  const handleUpdateNote = async (id: string, payload: UpdateNotePayload) => {
    try {
      if (client) {
        const updated = await client.updateNote(id, payload);
        setNotes((prev) => prev.map((n) => (n.id === id ? updated : n)));
      } else {
        setNotes((prev) =>
          prev.map((n) =>
            n.id === id
              ? {
                  ...n,
                  ...payload,
                  tags_list: payload.tags ?? n.tags_list,
                  updated_at: new Date().toISOString(),
                }
              : n,
          ),
        );
      }
    } catch {
      showToast('Failed to update note.');
    }
  };

  const handleDeleteNote = async (id: string) => {
    try {
      if (client) await client.deleteNote(id);
      setNotes((prev) => prev.filter((n) => n.id !== id));
      showToast('Note deleted.');
    } catch {
      showToast('Failed to delete note.');
    }
  };

  const handleCreateTemplate = async (payload: CreateTemplatePayload) => {
    try {
      if (client) {
        const created = await client.createTemplate(payload);
        setTemplates((prev) => [created, ...prev]);
      } else {
        const now = new Date().toISOString();
        setTemplates((prev) => [
          {
            id: `tpl_demo_${Date.now()}`,
            name: payload.name,
            description: payload.description ?? '',
            default_status: payload.default_status ?? 'ready',
            default_priority: payload.default_priority ?? 'medium',
            labels: payload.default_labels ?? [],
            checklist: payload.checklist ?? [],
            created_by: config.ownerHandle,
            created_at: now,
            updated_at: now,
          },
          ...prev,
        ]);
      }
      showToast('Template saved.');
    } catch {
      showToast('Failed to save template.');
    }
  };

  const handleDeleteTemplate = async (id: string) => {
    try {
      if (client) await client.deleteTemplate(id);
      setTemplates((prev) => prev.filter((t) => t.id !== id));
      showToast('Template deleted.');
    } catch {
      showToast('Failed to delete template.');
    }
  };

  const handleCreateWorkLog = async (payload: CreateWorkLogPayload) => {
    try {
      if (client) {
        const created = await client.createWorkLog(payload);
        setWorkLogs((prev) => [created, ...prev]);
        setTotalWorkSeconds((prev) => prev + created.duration_sec);
      } else {
        const now = new Date().toISOString();
        const entry: WorkLog = {
          id: `log_demo_${Date.now()}`,
          card_id: payload.card_id ?? null,
          project_id: payload.project_id ?? null,
          actor: config.ownerHandle,
          started_at: payload.started_at ?? now,
          ended_at: payload.ended_at ?? now,
          duration_sec: payload.duration_sec,
          note: payload.note ?? null,
          created_at: now,
        };
        setWorkLogs((prev) => [entry, ...prev]);
        setTotalWorkSeconds((prev) => prev + entry.duration_sec);
      }
      showToast('Time logged.');
    } catch {
      showToast('Failed to log time.');
    }
  };

  const handleDeleteWorkLog = async (id: string) => {
    try {
      if (client) await client.deleteWorkLog(id);
      setWorkLogs((prev) => {
        const target = prev.find((l) => l.id === id);
        if (target) setTotalWorkSeconds((sum) => Math.max(0, sum - target.duration_sec));
        return prev.filter((l) => l.id !== id);
      });
      showToast('Time log deleted.');
    } catch {
      showToast('Failed to delete time log.');
    }
  };

  const handleRefreshStandup = async (windowHours: number) => {
    if (!client) {
      setStandup((prev) => (prev ? { ...prev, window_hours: windowHours } : prev));
      return;
    }
    try {
      setStandup(await client.getStandup(windowHours));
    } catch {
      showToast('Failed to load standup.');
    }
  };

  const handleConnectEdgeFromHero = () => {
    const next: ConnectionConfig = {
      ...config,
      apiUrl: config.apiUrl.trim() || defaultApiUrl(),
      demoMode: false,
    };
    setConfig(next);
    safeStorageSet('local', CONFIG_STORAGE_KEY, JSON.stringify(next));
    setActiveTab('standards');
  };

  const streamBadge = STREAM_STATUS_BADGE[streamStatus];

  const activePresenceCount = presence.filter((n) => n.status !== 'offline').length;
  const availableHandles = useMemo(() => presence.map((p) => p.handle), [presence]);

  const tabs: { id: SurfaceTab; label: string; shortLabel?: string; count?: number; icon: typeof Inbox }[] = [
    { id: 'inbox', label: 'Review Inbox', shortLabel: 'Inbox', count: needsYouCards.length, icon: Inbox },
    {
      id: 'enterprise',
      label: 'Enterprise',
      shortLabel: 'Sheets',
      icon: Table2,
    },
    { id: 'tasks', label: 'Tasks', count: overdueTasks || undefined, icon: Building2 },
    { id: 'ops', label: 'Ops', count: opsEvents.length, icon: Activity },
    { id: 'factory', label: 'Factory', icon: Factory },
    { id: 'ship', label: 'Ship', count: shipStatus?.counts?.error || undefined, icon: Ship },
    { id: 'board', label: 'Delivery Board', shortLabel: 'Board', count: cards.length, icon: Kanban },
    { id: 'projects', label: 'Projects', count: projects.length, icon: FolderKanban },
    { id: 'graph', label: 'Graph', icon: GitFork },
    { id: 'workspace', label: 'Workspace', icon: Layers },
    { id: 'fleet', label: 'Fleet & Cron', shortLabel: 'Fleet', count: activePresenceCount, icon: Radio },
    { id: 'standards', label: 'Standards', count: standards.length, icon: BookOpen },
  ];

  const mobileTabs = tabs.filter((t) =>
    ['inbox', 'enterprise', 'tasks', 'ops', 'board', 'ship', 'workspace'].includes(t.id),
  );

  return (
    <div className="altitude-canvas text-ink min-h-screen pb-20 md:pb-10">
      <div className="altitude-horizon w-full" aria-hidden="true" />

      <header className="surface-header sticky top-0 z-30 border-b backdrop-blur-md">
        {isStaging && <StagingBanner />}
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2.5">
              <span className="brand-mark inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] font-mono text-xs font-bold">
                S
              </span>
              <span className="text-ink font-mono text-sm font-semibold tracking-tight">
                snxwboard
              </span>
            </div>

            <span
              className={`${
                streamBadge.alwaysShow ? 'inline-flex' : 'hidden sm:inline-flex'
              } items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${streamBadge.badge}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${streamBadge.dot}`} />
              {streamBadge.label}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {isDemo && heroDismissed && (
              <button
                type="button"
                onClick={() => {
                  setHeroDismissed(false);
                  setActiveTab('inbox');
                }}
                className="surface-muted text-ink-secondary hidden rounded-xl border px-2.5 py-1.5 text-xs font-medium transition hover:opacity-90 sm:inline-flex"
              >
                Overview
              </button>
            )}
            <button
              type="button"
              onPointerEnter={() => void loadCommandPalette().catch(() => {})}
              onFocus={() => void loadCommandPalette().catch(() => {})}
              onTouchStart={() => void loadCommandPalette().catch(() => {})}
              onClick={() => setPaletteOpen(true)}
              aria-label="Open Command Palette"
              className="surface-muted text-ink-secondary inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs transition hover:opacity-90"
            >
              <Search className="h-3.5 w-3.5" />
              <kbd className="hidden font-mono text-[10px] sm:inline">Ctrl+K</kbd>
            </button>

            <button
              type="button"
              onPointerEnter={() => void loadQuickCaptureModal().catch(() => {})}
              onFocus={() => void loadQuickCaptureModal().catch(() => {})}
              onTouchStart={() => void loadQuickCaptureModal().catch(() => {})}
              onClick={() => setCaptureOpen(true)}
              aria-label="Quick Capture"
              className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition"
            >
              <Zap className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Capture</span>
              <kbd className="hidden rounded border border-current/25 px-1 font-mono text-[10px] sm:inline">
                Q
              </kbd>
            </button>

            <button
              type="button"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              aria-label="Toggle color theme"
              className="surface-muted text-ink-secondary inline-flex h-8 w-8 items-center justify-center rounded-xl border transition hover:opacity-90"
            >
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            {onSignOut && (
              <button
                type="button"
                onClick={() => void onSignOut().then((problem) => problem && showToast(problem))}
                aria-label="Sign out"
                className="surface-muted text-ink-secondary inline-flex h-8 w-8 items-center justify-center rounded-xl border transition hover:opacity-90"
              >
                <LogOut className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        <nav
          aria-label="Primary"
          className="border-t border-[var(--border-subtle)]"
        >
          <div className="mx-auto flex max-w-7xl items-center gap-1 overflow-x-auto px-4 py-1.5 sm:px-6">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onPointerEnter={() => prefetchTab(tab.id)}
                  onFocus={() => prefetchTab(tab.id)}
                  onTouchStart={() => prefetchTab(tab.id)}
                  onClick={() => setActiveTab(tab.id)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition ${
                    isActive
                      ? 'btn-secondary'
                      : 'text-ink-secondary hover:bg-[var(--bg-surface-muted)]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{tab.label}</span>
                  {tab.count !== undefined && (
                    <span
                      className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                        (tab.id === 'inbox' || tab.id === 'ship' || tab.id === 'tasks') && tab.count > 0
                          ? tab.id !== 'inbox'
                            ? 'signal-failed border font-semibold'
                            : 'signal-needs-you border font-semibold'
                          : isActive
                            ? 'bg-current/15'
                            : 'surface-muted text-ink-secondary border'
                      }`}
                    >
                      {tab.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </nav>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-7 sm:px-6">
        {streamStatus === 'auth_required' && !isDemo && (
          <div className="surface-panel mb-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-xs">
            <div>
              <p className="text-ink font-semibold">Connect to your board</p>
              <p className="text-ink-muted mt-0.5">
                Enter your bearer token in Settings to load live data from this board.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setActiveTab('standards')}
              className="btn-secondary inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition hover:opacity-90"
            >
              Open Settings
            </button>
          </div>
        )}

        {streamStatus === 'auth_error' && (
          <div
            role="alert"
            className="signal-failed mb-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-xs font-medium"
          >
            <span>
              Signed out / token rejected — live stream paused. Update your bearer token or
              Cloudflare Access session in Settings to reconnect.
            </span>
            <button
              type="button"
              onClick={() => setActiveTab('standards')}
              className="surface-panel text-ink rounded-lg border px-3 py-1.5 text-xs font-semibold transition hover:opacity-90"
            >
              Open Settings
            </button>
          </div>
        )}

        {isDemo && activeTab === 'inbox' && !heroDismissed && (
          <CockpitHero
            onExploreDemo={() => setHeroDismissed(true)}
            onConnectEdge={handleConnectEdgeFromHero}
            onDismiss={() => setHeroDismissed(true)}
          />
        )}

        {activeTab === 'inbox' && (
          <ReviewInbox
            cards={cards}
            selectedCardId={activeInboxCardId}
            onSelectCard={setSelectedInboxCardId}
            showOtherStatuses={showOtherInboxCards}
            onToggleShowOtherStatuses={() => setShowOtherInboxCards((prev) => !prev)}
            reviseCardId={reviseCardId}
            onOpenRevise={setReviseCardId}
            onDecision={handleDecision}
            onSnooze={handleSnooze}
            busyCardId={busyCardId}
            streamStatus={streamStatus}
            wipCap={wipCap}
          />
        )}

        {activeTab === 'enterprise' && (
          <ChunkLoadErrorBoundary label="Enterprise SoT">
            <Suspense fallback={<TabSkeleton label="Loading Enterprise SoT…" />}>
              <EnterpriseSheetView
                client={client}
                demo={isDemo}
                revision={enterpriseRevision}
                connected={streamStatus === 'connected'}
                showToast={showToast}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
        )}

        {activeTab === 'tasks' && (
          <ChunkLoadErrorBoundary label="Company Tasks">
            <Suspense fallback={<TabSkeleton label="Loading Company Tasks…" />}>
              <CompanyTasksView
                state={companyTasks}
                showToast={showToast}
                teamApi={onSignOut ? null : client}
                linkOrigin={config.apiUrl === teamApiUrl() ? window.location.origin : null}
                isDemo={isDemo}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
        )}

        {activeTab === 'ops' && (
          <ChunkLoadErrorBoundary label="Ops Feed">
            <Suspense fallback={<TabSkeleton label="Loading Ops Feed…" />}>
              <OpsAndFactoryView
                mode="ops"
                events={opsEvents}
                digests={opsDigests}
                summary={factorySummary}
                streamStatus={streamStatus}
                onRefresh={client ? handleRefreshOps : undefined}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
        )}

        {activeTab === 'factory' && (
          <ChunkLoadErrorBoundary label="Delivery Factory">
            <Suspense fallback={<TabSkeleton label="Loading Delivery Factory…" />}>
              <OpsAndFactoryView
                mode="factory"
                events={opsEvents}
                digests={opsDigests}
                summary={factorySummary}
                streamStatus={streamStatus}
                onRefresh={client ? handleRefreshOps : undefined}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
        )}

        {activeTab === 'ship' && (
          <ChunkLoadErrorBoundary label="Ship Matrix">
            <Suspense fallback={<TabSkeleton label="Loading Ship Matrix…" />}>
              <ShipMatrixView
                shipStatus={shipStatus}
                onUpsertRepo={handleUpsertShipRepo}
                onDeleteRepo={handleDeleteShipRepo}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
        )}

        {activeTab === 'board' && (
          <ChunkLoadErrorBoundary label="Delivery Board">
            <Suspense fallback={<TabSkeleton label="Loading Delivery Board…" />}>
              <DeliveryBoard
                cards={cards}
                messages={messages}
                ownerHandle={config.ownerHandle}
                availableHandles={availableHandles}
                onCreateCard={handleCreateCard}
                onPostMessage={handlePostMessage}
                streamStatus={streamStatus}
                runs={runs}
                onDispatchCard={handleDispatchCard}
                onStopRun={handleStopRun}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
        )}

        {activeTab === 'projects' && (
          <ChunkLoadErrorBoundary label="Projects & Backlog">
            <Suspense fallback={<TabSkeleton label="Loading Projects & Backlog…" />}>
              <ProjectsAndBacklogView
                projects={projects}
                cards={cards}
                onCreateProject={handleCreateProject}
                onUpdateProject={handleUpdateProject}
                onDeleteProject={handleDeleteProject}
                onPatchCard={handlePatchCard}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
        )}

        {activeTab === 'graph' && (
          <ChunkLoadErrorBoundary label="Graph & Timeline">
            <Suspense fallback={<TabSkeleton label="Loading Graph & Timeline…" />}>
              <GraphAndTimelineView cards={cards} schedules={schedules} />
            </Suspense>
          </ChunkLoadErrorBoundary>
        )}

        {activeTab === 'workspace' && (
          <ChunkLoadErrorBoundary label="Workspace Tools">
            <Suspense fallback={<TabSkeleton label="Loading Workspace Tools…" />}>
              <WorkspaceToolsView
                standup={standup}
                notes={notes}
                templates={templates}
                workLogs={workLogs}
                totalWorkSeconds={totalWorkSeconds}
                cards={cards}
                projects={projects}
                onRefreshStandup={handleRefreshStandup}
                onCreateNote={handleCreateNote}
                onUpdateNote={handleUpdateNote}
                onDeleteNote={handleDeleteNote}
                onCreateTemplate={handleCreateTemplate}
                onDeleteTemplate={handleDeleteTemplate}
                onSpawnCard={handleCreateCard}
                onCreateWorkLog={handleCreateWorkLog}
                onDeleteWorkLog={handleDeleteWorkLog}
                onClipNote={handleClipNote}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
        )}

        {activeTab === 'fleet' && (
          <ChunkLoadErrorBoundary label="Fleet & Cron">
            <Suspense fallback={<TabSkeleton label="Loading Fleet & Cron…" />}>
              <FleetAndSchedules
                presence={presence}
                schedules={schedules}
                availableHandles={availableHandles}
                onCreateSchedule={handleCreateSchedule}
                onDeleteSchedule={handleDeleteSchedule}
                streamStatus={streamStatus}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
        )}

        {activeTab === 'standards' && (
          <ChunkLoadErrorBoundary label="Standards & Settings">
            <Suspense fallback={<TabSkeleton label="Loading Standards & Settings…" />}>
              <StandardsAndSettings
                standards={standards}
                cards={cards}
                config={config}
                hasToken={Boolean(sessionToken)}
                streamStatus={streamStatus}
                onCreateStandard={handleCreateStandard}
                onSaveConfig={handleSaveConfig}
                onClearToken={handleClearToken}
                onResetDemo={handleResetDemo}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
        )}
      </main>

      <nav
        aria-label="Mobile Navigation"
        className="surface-header fixed inset-x-0 bottom-0 z-30 grid grid-cols-7 border-t backdrop-blur-md md:hidden"
      >
        {mobileTabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onPointerEnter={() => prefetchTab(tab.id)}
              onFocus={() => prefetchTab(tab.id)}
              onTouchStart={() => prefetchTab(tab.id)}
              onClick={() => setActiveTab(tab.id)}
              className={`flex flex-col items-center justify-center gap-1 py-2.5 text-[11px] font-medium ${
                isActive ? 'text-ink font-semibold' : 'text-ink-muted'
              }`}
            >
              <div className="relative">
                <Icon className="h-4 w-4" />
                {tab.id === 'inbox' && (tab.count ?? 0) > 0 && (
                  <span className="signal-needs-you absolute -top-1.5 -right-2.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full border px-1 font-mono text-[9px] font-bold">
                    {tab.count}
                  </span>
                )}
              </div>
              <span>{tab.shortLabel ?? tab.label}</span>
            </button>
          );
        })}
      </nav>

      <Toast toast={toast} onHide={hideToast} />

      {paletteOpen && (
        <ChunkLoadErrorBoundary label="Command Palette">
          <Suspense fallback={<ModalLoadingOverlay label="Opening Command Palette…" />}>
            <CommandPalette
              open={paletteOpen}
              onClose={() => setPaletteOpen(false)}
              cards={cards}
              opsEvents={opsEvents}
              projects={projects}
              notes={notes}
              standards={standards}
              presence={presence}
              theme={theme}
              onNavigate={setActiveTab}
              onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              onOpenQuickCapture={() => setCaptureOpen(true)}
            />
          </Suspense>
        </ChunkLoadErrorBoundary>
      )}

      {captureOpen && (
        <ChunkLoadErrorBoundary label="Quick Capture">
          <Suspense fallback={<ModalLoadingOverlay label="Opening Quick Capture…" />}>
            <QuickCaptureModal
              open={captureOpen}
              onClose={() => setCaptureOpen(false)}
              availableHandles={availableHandles}
              onSubmit={handleQuickCaptureSubmit}
            />
          </Suspense>
        </ChunkLoadErrorBoundary>
      )}
    </div>
  );
}
