import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Activity,
  BookOpen,
  Building2,
  ChevronDown,
  Factory,
  FileText,
  FolderKanban,
  GitFork,
  Inbox,
  Kanban,
  Laptop,
  Layers,
  LogOut,
  Moon,
  Radio,
  Search,
  Ship,
  Sun,
  Zap,
} from 'lucide-react';
import { DevicesPanel } from './components/DevicesPanel';
import { SignInScreen } from './components/SignInScreen';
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

let documentsViewPromise: Promise<{ default: typeof import('./components/DocumentsView').DocumentsView }> | null = null;
const loadDocumentsView = () =>
  (documentsViewPromise ??= import('./components/DocumentsView')
    .then((m) => ({ default: m.DocumentsView }))
    .catch((err) => {
      documentsViewPromise = null;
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

const CommandPalette = lazy(loadCommandPalette);
const CompanyTasksView = lazy(loadCompanyTasksView);
const DeliveryBoard = lazy(loadDeliveryBoard);
const FleetAndSchedules = lazy(loadFleetAndSchedules);
const QuickCaptureModal = lazy(loadQuickCaptureModal);
const StandardsAndSettings = lazy(loadStandardsAndSettings);
const OpsAndFactoryView = lazy(loadOpsAndFactoryView);
const ShipMatrixView = lazy(loadShipMatrixView);
const ProjectsAndBacklogView = lazy(loadProjectsAndBacklogView);
const GraphAndTimelineView = lazy(loadGraphAndTimelineView);
const DocumentsView = lazy(loadDocumentsView);
const WorkspaceToolsView = lazy(loadWorkspaceToolsView);

const TAB_PRELOADERS: Partial<Record<SurfaceTab, () => Promise<unknown>>> = {
  documents: loadDocumentsView,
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
import { DEFAULT_CONNECTION_CONFIG } from './lib/snxwbox';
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
  AuthMe,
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
  DeviceRecord,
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

const CONFIG_STORAGE_KEY = 'snxwboard.connection.v1';
const TOKEN_SESSION_KEY = 'snxwboard.session.token.v1';
const NAV_EXPANDED_STORAGE_KEY = 'snxwboard.nav.expanded.v1';

function loadInitialConfig(): ConnectionConfig {
  const envApi = (import.meta.env?.VITE_SNXWBOARD_API_URL as string | undefined)?.trim();
  const safeEnvApi = envApi ? sanitizeApiBaseUrl(envApi) : null;
  const fallback: ConnectionConfig = isSnxwboxStaging()
    ? {
        ...DEFAULT_CONNECTION_CONFIG,
        apiUrl: SNXWBOX_API_URL,
        authMode: 'cloudflare_access',
        ownerHandle: SNXWBOX_OWNER_HANDLE,
      }
    : safeEnvApi
      ? { ...DEFAULT_CONNECTION_CONFIG, apiUrl: safeEnvApi }
      : { ...DEFAULT_CONNECTION_CONFIG, apiUrl: defaultApiUrl() };

  const raw = safeStorageGet('local', CONFIG_STORAGE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<ConnectionConfig>;
      const safeApi = parsed.apiUrl ? sanitizeApiBaseUrl(parsed.apiUrl) : null;
      const safeDaemon = parsed.localDaemonUrl
        ? sanitizeApiBaseUrl(parsed.localDaemonUrl) ?? ''
        : DEFAULT_CONNECTION_CONFIG.localDaemonUrl;
      return {
        apiUrl: safeApi || fallback.apiUrl,
        authMode: parsed.authMode === 'cloudflare_access' ? 'cloudflare_access' : fallback.authMode,
        ownerHandle: parsed.ownerHandle?.trim() || fallback.ownerHandle,
        localDaemonUrl: safeDaemon,
      };
    } catch {
      // Ignore malformed stored settings and use live defaults.
    }
  }
  return fallback;
}

function loadSessionToken(): string {
  return safeStorageGet('session', TOKEN_SESSION_KEY) ?? '';
}

function loadNavExpanded(): boolean {
  const stored = safeStorageGet('local', NAV_EXPANDED_STORAGE_KEY);
  return stored === '1' || stored === 'true';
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

export function App(props: AppProps) {
  const { initialConfig, initialToken, initialTab, onSignOut, onSessionCheck } = props;
  const [config, setConfig] = useState<ConnectionConfig>(() => initialConfig ?? loadInitialConfig());
  const [sessionToken, setSessionToken] = useState<string>(() => initialToken ?? loadSessionToken());
  const [theme, setTheme] = useState<ThemeMode>(loadInitialTheme);
  const [activeTab, setActiveTab] = useState<SurfaceTab>(initialTab ?? 'inbox');
  const [navExpanded, setNavExpanded] = useState<boolean>(loadNavExpanded);
  const [devices, setDevices] = useState<DeviceRecord[] | null>(null);
  const [cardsLoaded, setCardsLoaded] = useState(false);
  const [identity, setIdentity] = useState<AuthMe | null>(null);
  const [authPhase, setAuthPhase] = useState<'checking' | 'authenticated' | 'unauthenticated'>(() =>
    (initialToken ?? loadSessionToken()).trim() ? 'authenticated' : 'checking',
  );
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const [cards, setCards] = useState<Card[]>([]);
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [presence, setPresence] = useState<PresenceNode[]>([]);
  const [standards, setStandards] = useState<Standard[]>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [opsEvents, setOpsEvents] = useState<OpsEvent[]>([]);
  const [opsDigests, setOpsDigests] = useState<OpsDigest[]>([]);
  const [factorySummary, setFactorySummary] = useState<FactorySummary | null>(null);
  const [shipStatus, setShipStatus] = useState<ShipStatusResponse>({
    repos: [],
    counts: { total: 0, ok: 0, stale: 0, never_synced: 0, error: 0 },
  });
  const [projects, setProjects] = useState<Project[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [runs, setRuns] = useState<SandboxRun[]>([]);
  const [templates, setTemplates] = useState<CardTemplate[]>([]);
  const [workLogs, setWorkLogs] = useState<WorkLog[]>([]);
  const [totalWorkSeconds, setTotalWorkSeconds] = useState<number>(0);
  const [standup, setStandup] = useState<StandupSummary | null>(null);

  const [showOtherInboxCards, setShowOtherInboxCards] = useState(false);
  const [selectedInboxCardId, setSelectedInboxCardId] = useState<string | null>(null);
  const [reviseCardId, setReviseCardId] = useState<string | null>(null);
  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [wipCap, setWipCap] = useState<WipCapState | undefined>(undefined);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const { toast, showToast, hideToast } = useToast();
  const [streamStatus, setStreamStatus] = useState<AppStreamStatus>('connecting');

  const isStaging = isSnxwboxStaging();
  const activeHandle = (identity?.handle ?? config.ownerHandle ?? '@owner').trim() || '@owner';

  useEffect(() => {
    if (isStaging) document.title = withStagingTitle(document.title);
  }, [isStaging]);

  const client = useMemo(() => {
    const apiUrl = sanitizeApiBaseUrl(config.apiUrl) ?? defaultApiUrl();
    return new SnxwBoardClient({
      baseUrl: resolveApiTransportUrl(apiUrl),
      token: sessionToken || undefined,
      authMode: config.authMode,
    });
  }, [config.apiUrl, sessionToken, config.authMode]);

  useEffect(() => {
    if (authPhase !== 'checking') return;
    let cancelled = false;
    void client
      .getAuthMe()
      .then((me) => {
        if (cancelled) return;
        setIdentity(me);
        setAuthNotice(null);
        setConfig((prev) => ({ ...prev, ownerHandle: me.handle }));
        setAuthPhase('authenticated');
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          setIdentity(null);
          setAuthPhase('unauthenticated');
          return;
        }
        setIdentity(null);
        setAuthNotice('Could not reach the live board. Check your connection and try again.');
        setAuthPhase('unauthenticated');
      });
    return () => {
      cancelled = true;
    };
  }, [authPhase, client]);

  const companyTasks = useCompanyTasks({
    client,
    enabled: authPhase === 'authenticated',
    connected: streamStatus === 'connected',
    ownerHandle: activeHandle,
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
    if (authPhase !== 'authenticated') return;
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
    setDevices(null);
    setCardsLoaded(false);
    setStreamStatus('connecting');

    const hasToken = sessionToken.trim().length > 0;

    void client
      .getDevices()
      .then((nextDevices) => {
        if (!cancelled) setDevices(nextDevices);
      })
      .catch(() => {
        if (!cancelled) setDevices(null);
      });

    void Promise.all([
      client.getCardsWithMeta(),
      client.getPresence(),
      client.getStandards(),
      client.getSchedules(),
    ])
      .then(([cardRes, nextPresence, nextStandards, nextSchedules]) => {
        if (cancelled) return;
        setCards(cardRes.cards);
        setCardsLoaded(true);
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
          if (hasToken) {
            setStreamStatus('auth_error');
            showToast('Signed out / token rejected. Check your credentials in Settings.');
          } else {
            setIdentity(null);
            setAuthPhase('unauthenticated');
          }
        } else {
          setStreamStatus('closed');
          showToast('Could not reach edge API. Verify URL and CORS settings.');
        }
      });

    const sub = client.subscribeInboxStream({
      handle: activeHandle,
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
            setIdentity(null);
            setAuthPhase('unauthenticated');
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
          } else if (evt.event === 'note_deleted') {
            const deleted = JSON.parse(evt.data) as { id?: unknown };
            if (typeof deleted.id === 'string') {
              setNotes((prev) => prev.filter((note) => note.id !== deleted.id));
            }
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
          }
        } catch {
        }
      },
    });

    return () => {
      cancelled = true;
      sub.close();
    };
  }, [authPhase, client, activeHandle, sessionToken, showToast, onCompanyTasksChange, onSessionCheck]);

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
        const res = await client.decideCard(cardId, payload);
        setCards((prev) => prev.map((c) => (c.id === cardId ? res.card : c)));
        if (res.promoted_standard) {
          const promoted = res.promoted_standard;
          setStandards((prev) =>
            prev.some((s) => s.id === promoted.id) ? prev : [promoted, ...prev],
          );
        }
        const label =
          payload.action === 'revise' && payload.promote_to_standard
            ? 'Revision sent and promoted to snxw://standards.'
            : payload.action === 'approve'
              ? 'Card approved and moved to Shipped.'
              : payload.action === 'revise'
                ? 'Revision feedback dispatched.'
                : 'Card reverted to Ready.';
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
    [busyCardId, client, showToast],
  );

  const handleSnooze = useCallback(
    async (cardId: string, durationMinutes: number | null) => {
      if (busyCardId) return;
      setBusyCardId(cardId);
      try {
        const updated = await client.snoozeCard(cardId, durationMinutes);
        setCards((prev) => prev.map((c) => (c.id === cardId ? updated : c)));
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
      const created = await client.createCard(payload);
      setCards((prev) => upsertById(prev, created, true));
      showToast(`Card created for ${payload.assignee_handle ?? '@builder-1'}.`);
    } catch {
      showToast('Failed to create card.');
    }
  };

  const handlePostMessage = async (payload: CreateMessagePayload) => {
    try {
      const created = await client.postMessage(payload);
      setMessages((prev) => upsertById(prev, created));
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
      from_handle: activeHandle,
      to_handle: parsed.toHandle,
      command: parsed.command,
      body: parsed.body,
    });
  };

  const handleCreateStandard = async (payload: CreateStandardPayload) => {
    try {
      const created = await client.createStandard(payload);
      setStandards((prev) => [created, ...prev]);
      showToast('Standard saved.');
    } catch {
      showToast('Failed to save standard.');
    }
  };

  const handleCreateSchedule = async (payload: CreateSchedulePayload) => {
    try {
      const created = await client.createSchedule(payload);
      setSchedules((prev) => [created, ...prev]);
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
      await client.deleteSchedule(scheduleId);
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
      if (newToken.trim()) setAuthPhase('authenticated');
    }
    showToast('Connected to edge API.');
  };

  const handleClearToken = () => {
    setSessionToken('');
    safeStorageSet('session', TOKEN_SESSION_KEY, null);
    setIdentity(null);
    setAuthPhase('checking');
    showToast('Session token cleared.');
  };

  const handleTokenSubmit = (token: string) => {
    setSessionToken(token);
    safeStorageSet('session', TOKEN_SESSION_KEY, token);
    setAuthNotice(null);
    setAuthPhase('authenticated');
    showToast('Connected with API token.');
  };

  const handleLogout = async () => {
    if (onSignOut) {
      const problem = await onSignOut();
      if (problem) showToast(problem);
      return;
    }
    try {
      await client.logout();
    } catch {
    }
    setSessionToken('');
    safeStorageSet('session', TOKEN_SESSION_KEY, null);
    setIdentity(null);
    setAuthPhase('unauthenticated');
    setStreamStatus('connecting');
    setCards([]);
    setMessages([]);
    setPresence([]);
    setStandards([]);
    setSchedules([]);
    setOpsEvents([]);
    setOpsDigests([]);
    setFactorySummary(null);
    setProjects([]);
    setNotes([]);
    setRuns([]);
    setTemplates([]);
    setWorkLogs([]);
    setDevices(null);
    setCardsLoaded(false);
    setStandup(null);
    showToast('Signed out.');
  };

  const handleRefreshOps = async (windowHours = 24) => {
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
      await client.upsertShipRepo(payload);
      setShipStatus(await client.getShipStatus());
      showToast(`Tracked ${payload.repo}.`);
    } catch {
      showToast('Failed to save tracked repo.');
    }
  };

  const handleDeleteShipRepo = async (repo: string) => {
    try {
      await client.deleteShipRepo(repo);
      setShipStatus(await client.getShipStatus());
      showToast(`Removed ${repo}.`);
    } catch {
      showToast('Failed to remove tracked repo.');
    }
  };

  const handlePatchCard = async (cardId: string, payload: PatchCardPayload) => {
    try {
      const updated = await client.patchCard(cardId, payload);
      setCards((prev) => prev.map((c) => (c.id === cardId ? updated : c)));
      showToast('Card updated.');
    } catch {
      showToast('Failed to update card.');
    }
  };

  const handleCreateProject = async (payload: CreateProjectPayload) => {
    try {
      const created = await client.createProject(payload);
      setProjects((prev) => [created, ...prev]);
      showToast(`Project "${payload.name}" created.`);
    } catch {
      showToast('Failed to create project.');
    }
  };

  const handleUpdateProject = async (id: string, payload: UpdateProjectPayload) => {
    try {
      await client.updateProject(id, payload);
      setProjects(await client.getProjects());
      showToast('Project updated.');
    } catch {
      showToast('Failed to update project.');
    }
  };

  const handleDeleteProject = async (id: string) => {
    try {
      await client.deleteProject(id);
      setProjects((prev) => prev.filter((p) => p.id !== id));
      showToast('Project deleted.');
    } catch {
      showToast('Failed to delete project.');
    }
  };

  const handleCreateNote = async (payload: CreateNotePayload) => {
    try {
      const created = await client.createNote(payload);
      setNotes((prev) => upsertById(prev, created, true));
      showToast('Document saved.');
    } catch {
      showToast('Failed to save document.');
    }
  };

  const handleClipNote = async (payload: ClipNotePayload): Promise<boolean> => {
    try {
      const { note } = await client.clipNote(payload);
      setNotes((prev) => upsertById(prev, note, true));
      showToast(`Clipped "${note.title}".`);
      return true;
    } catch (err: unknown) {
      showToast(getApiErrorMessage(err) ?? 'Could not clip that page.');
      return false;
    }
  };

  const handleDispatchCard = async (cardId: string, payload: DispatchSandboxPayload) => {
    try {
      const { run, card } = await client.dispatchCard(cardId, payload);
      setRuns((prev) => upsertById(prev, run, true));
      setCards((prev) => upsertById(prev, card, true));
      showToast('Sandbox started.');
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
      const { run, card } = await client.stopRun(runId);
      setRuns((prev) => upsertById(prev, run, true));
      if (card) setCards((prev) => upsertById(prev, card, true));
      showToast('Sandbox stopped.');
    } catch (err: unknown) {
      showToast(getApiErrorMessage(err) ?? 'Could not stop the sandbox.');
    }
  };

  const handleUpdateNote = async (id: string, payload: UpdateNotePayload) => {
    try {
      const updated = await client.updateNote(id, payload);
      setNotes((prev) => prev.map((n) => (n.id === id ? updated : n)));
    } catch {
      showToast('Failed to update document.');
    }
  };

  const handleDeleteNote = async (id: string) => {
    try {
      await client.deleteNote(id);
      setNotes((prev) => prev.filter((n) => n.id !== id));
      showToast('Document deleted.');
    } catch {
      showToast('Failed to delete document.');
    }
  };

  const handleCreateTemplate = async (payload: CreateTemplatePayload) => {
    try {
      const created = await client.createTemplate(payload);
      setTemplates((prev) => [created, ...prev]);
      showToast('Template saved.');
    } catch {
      showToast('Failed to save template.');
    }
  };

  const handleDeleteTemplate = async (id: string) => {
    try {
      await client.deleteTemplate(id);
      setTemplates((prev) => prev.filter((t) => t.id !== id));
      showToast('Template deleted.');
    } catch {
      showToast('Failed to delete template.');
    }
  };

  const handleCreateWorkLog = async (payload: CreateWorkLogPayload) => {
    try {
      const created = await client.createWorkLog(payload);
      setWorkLogs((prev) => [created, ...prev]);
      setTotalWorkSeconds((prev) => prev + created.duration_sec);
      showToast('Time logged.');
    } catch {
      showToast('Failed to log time.');
    }
  };

  const handleDeleteWorkLog = async (id: string) => {
    try {
      await client.deleteWorkLog(id);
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
    try {
      setStandup(await client.getStandup(windowHours));
    } catch {
      showToast('Failed to load standup.');
    }
  };

  const streamBadge = STREAM_STATUS_BADGE[streamStatus];

  const activePresenceCount = presence.filter((n) => n.status !== 'offline').length;
  const deviceList = devices ?? [];
  const connectedDeviceCount = deviceList.filter((d) => !d.revoked_at).length;
  const onlineDeviceCount = deviceList.filter((d) => !d.revoked_at && d.online).length;
  const connectedDevicesCount = Math.max(connectedDeviceCount, activePresenceCount);
  const devicesBadgeCount = onlineDeviceCount || activePresenceCount || undefined;
  const availableHandles = useMemo(() => presence.map((p) => p.handle), [presence]);

  type TabDef = {
    id: SurfaceTab;
    label: string;
    shortLabel?: string;
    count?: number;
    icon: typeof Inbox;
  };

  const coreTabs: TabDef[] = [
    { id: 'inbox', label: 'Review Inbox', shortLabel: 'Inbox', count: needsYouCards.length, icon: Inbox },
    { id: 'documents', label: 'Documents', shortLabel: 'Docs', count: notes.length || undefined, icon: FileText },
    { id: 'devices', label: 'Devices', shortLabel: 'Devices', count: devicesBadgeCount, icon: Laptop },
    { id: 'standards', label: 'Standards', shortLabel: 'Standards', count: standards.length || undefined, icon: BookOpen },
  ];

  const advancedTabs: TabDef[] = [
    { id: 'board', label: 'Delivery Board', shortLabel: 'Board', count: cards.length || undefined, icon: Kanban },
    { id: 'tasks', label: 'Tasks', shortLabel: 'Tasks', count: overdueTasks || undefined, icon: Building2 },
    { id: 'ops', label: 'Ops', shortLabel: 'Ops', count: opsEvents.length || undefined, icon: Activity },
    { id: 'factory', label: 'Factory', shortLabel: 'Factory', icon: Factory },
    { id: 'ship', label: 'Ship', shortLabel: 'Ship', count: shipStatus?.counts?.error || undefined, icon: Ship },
    { id: 'projects', label: 'Projects', shortLabel: 'Projects', count: projects.length || undefined, icon: FolderKanban },
    { id: 'graph', label: 'Graph', shortLabel: 'Graph', icon: GitFork },
    { id: 'workspace', label: 'Workspace', shortLabel: 'Workspace', icon: Layers },
    { id: 'fleet', label: 'Fleet & Cron', shortLabel: 'Fleet', count: activePresenceCount || undefined, icon: Radio },
  ];

  const activeAdvancedTab = advancedTabs.find((tab) => tab.id === activeTab);
  const visibleDesktopTabs = [
    ...coreTabs,
    ...(navExpanded ? advancedTabs : activeAdvancedTab ? [activeAdvancedTab] : []),
  ];
  const mobileTabs = coreTabs;

  const toggleNavExpanded = () => {
    setNavExpanded((prev) => {
      const next = !prev;
      safeStorageSet('local', NAV_EXPANDED_STORAGE_KEY, next ? '1' : '0');
      return next;
    });
  };

  if (authPhase !== 'authenticated') {
    return (
      <SignInScreen
        apiUrl={config.apiUrl || defaultApiUrl()}
        checking={authPhase === 'checking'}
        notice={authNotice}
        isStaging={isStaging}
        onTokenSubmit={handleTokenSubmit}
      />
    );
  }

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
            {identity && (
              <span className="surface-muted text-ink-secondary hidden items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] sm:inline-flex">
                {identity.handle}
              </span>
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
            <button
              type="button"
              onClick={() => void handleLogout()}
              aria-label="Sign out"
              className="surface-muted text-ink-secondary inline-flex h-8 w-8 items-center justify-center rounded-xl border transition hover:opacity-90"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>

        <nav
          aria-label="Primary"
          className="border-t border-[var(--border-subtle)]"
        >
          <div className="mx-auto flex max-w-7xl items-center gap-1 overflow-x-auto px-4 py-1.5 sm:px-6">
            {visibleDesktopTabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-tab-id={tab.id}
                  aria-current={isActive ? 'page' : undefined}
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
            <button
              type="button"
              onClick={toggleNavExpanded}
              aria-expanded={navExpanded}
              aria-label="More views"
              className="text-ink-muted hover:bg-[var(--bg-surface-muted)] ml-auto inline-flex shrink-0 items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition"
            >
              <span>More</span>
              <ChevronDown
                className={`h-3.5 w-3.5 transition ${navExpanded ? 'rotate-180' : ''}`}
              />
            </button>
          </div>
        </nav>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-7 sm:px-6">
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

        {activeTab === 'documents' && (
          <ChunkLoadErrorBoundary label="Documents & Knowledge">
            <Suspense fallback={<TabSkeleton label="Loading Documents…" />}>
              <DocumentsView
                notes={notes}
                projects={projects}
                streamStatus={streamStatus}
                onCreateNote={handleCreateNote}
                onUpdateNote={handleUpdateNote}
                onDeleteNote={handleDeleteNote}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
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
            connectedDevicesCount={devices === null ? null : connectedDevicesCount}
            devicesLoaded={devices !== null}
            cardsLoaded={cardsLoaded}
            onOpenDevices={() => setActiveTab('devices')}
          />
        )}

        {activeTab === 'devices' && (
          <div className="mx-auto max-w-4xl space-y-6">
            <div className="surface-sunrise-wash flex flex-wrap items-center justify-between gap-4 rounded-2xl border px-5 py-4">
              <div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <h1 className="text-ink text-lg font-semibold tracking-tight">Devices</h1>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                      onlineDeviceCount > 0
                        ? 'signal-shipped font-semibold'
                        : 'surface-panel text-ink-secondary'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        onlineDeviceCount > 0 ? 'dot-shipped' : 'bg-ink-muted/50'
                      }`}
                    />
                    {onlineDeviceCount} online · {connectedDeviceCount} registered
                  </span>
                </div>
                <p className="text-ink-muted mt-1 text-xs">
                  Connect any laptop, workstation, or Cloud VM in 15 seconds. Approve in the
                  browser and revoke any machine in one click.
                </p>
              </div>
            </div>

            <DevicesPanel
              client={client}
              apiUrl={config.apiUrl}
              authMode={config.authMode}
              onDevicesChange={setDevices}
            />

            <section
              aria-label="Live Agent Presence"
              className="surface-panel space-y-3 rounded-2xl border p-5"
            >
              <div className="flex items-start gap-2.5">
                <Radio className="text-ink-muted mt-0.5 h-5 w-5" />
                <div>
                  <h2 className="text-ink text-base font-semibold">Live Agent Presence</h2>
                  <p className="text-ink-muted text-xs">
                    Machines and agents currently reporting into this workspace.
                  </p>
                </div>
              </div>
              {presence.length === 0 ? (
                <p className="text-ink-muted text-xs">
                  No live agents reporting yet. Run snxw login and snxw up on any machine.
                </p>
              ) : (
                <ul className="space-y-2.5">
                  {presence.map((node) => (
                    <li
                      key={node.id}
                      className="surface-muted flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 rounded-full ${
                              node.status === 'offline' ? 'bg-ink-muted/50' : 'dot-running'
                            }`}
                          />
                          <span className="text-ink truncate text-sm font-semibold">
                            {node.machine_name}
                          </span>
                          <span className="text-ink-muted font-mono text-[11px]">
                            {node.handle}
                          </span>
                        </div>
                        {(node.active_repo || node.active_branch) && (
                          <p className="text-ink-muted mt-1 truncate font-mono text-[11px]">
                            {[node.active_repo, node.active_branch].filter(Boolean).join(' · ')}
                          </p>
                        )}
                      </div>
                      <span className="surface-panel text-ink-secondary rounded-full border px-2 py-0.5 text-[11px] font-medium">
                        {node.status}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        )}

        {activeTab === 'tasks' && (
          <ChunkLoadErrorBoundary label="Company Tasks">
            <Suspense fallback={<TabSkeleton label="Loading Company Tasks…" />}>
              <CompanyTasksView
                state={companyTasks}
                showToast={showToast}
                teamApi={onSignOut ? null : client}
                linkOrigin={config.apiUrl === teamApiUrl() ? window.location.origin : null}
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
                onRefresh={handleRefreshOps}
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
                onRefresh={handleRefreshOps}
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
                ownerHandle={activeHandle}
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
                client={client}
              />
            </Suspense>
          </ChunkLoadErrorBoundary>
        )}
      </main>

      <nav
        aria-label="Mobile Navigation"
        className="surface-header fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t backdrop-blur-md md:hidden"
      >
        {mobileTabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              aria-current={isActive ? 'page' : undefined}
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
