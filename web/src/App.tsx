import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  BookOpen,
  Inbox,
  Kanban,
  Moon,
  Radio,
  Search,
  Sun,
  Zap,
} from 'lucide-react';
import { CockpitHero } from './components/CockpitHero';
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

const CommandPalette = lazy(loadCommandPalette);
const DeliveryBoard = lazy(loadDeliveryBoard);
const FleetAndSchedules = lazy(loadFleetAndSchedules);
const QuickCaptureModal = lazy(loadQuickCaptureModal);
const StandardsAndSettings = lazy(loadStandardsAndSettings);

const TAB_PRELOADERS: Partial<Record<SurfaceTab, () => Promise<unknown>>> = {
  board: loadDeliveryBoard,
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
  mapBoardStatusToEdge,
  mapEdgeCard,
  mapEdgeMessage,
  mapEdgePresence,
  SnxwBoardClient,
  type RawCardInput,
  type RawMessageInput,
  type RawPresenceInput,
} from './lib/api';
import {
  DEFAULT_CONNECTION_CONFIG,
  DEMO_CARDS,
  DEMO_MESSAGES,
  DEMO_PRESENCE,
  DEMO_SCHEDULES,
  DEMO_STANDARDS,
} from './lib/demoData';
import { sanitizeApiBaseUrl } from './lib/security';
import type {
  AppStreamStatus,
  Card,
  ConnectionConfig,
  CreateCardPayload,
  CreateMessagePayload,
  CreateSchedulePayload,
  CreateStandardPayload,
  DecisionPayload,
  ParsedQuickCapture,
  PresenceNode,
  Schedule,
  Standard,
  SurfaceTab,
  ThemeMode,
  ThreadMessage,
  WipCapState,
} from './lib/types';

const CONFIG_STORAGE_KEY = 'snxwboard.connection.v1';
const TOKEN_SESSION_KEY = 'snxwboard.session.token.v1';
const THEME_STORAGE_KEY = 'snxwboard.theme.v1';

function loadInitialConfig(): ConnectionConfig {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (raw) {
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
    }
  } catch {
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
  return DEFAULT_CONNECTION_CONFIG;
}

function loadSessionToken(): string {
  try {
    return sessionStorage.getItem(TOKEN_SESSION_KEY) ?? '';
  } catch {
    return '';
  }
}

function loadInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
  }
  return 'dark';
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
}

function emptyState<T>(): T[] {
  return [];
}

export function App(props: AppProps) {
  const { initialConfig, initialToken, initialTab } = props;
  const [config, setConfig] = useState<ConnectionConfig>(() => initialConfig ?? loadInitialConfig());
  const [sessionToken, setSessionToken] = useState<string>(() => initialToken ?? loadSessionToken());
  const [theme, setTheme] = useState<ThemeMode>(loadInitialTheme);
  const [activeTab, setActiveTab] = useState<SurfaceTab>(initialTab ?? 'inbox');

  const initialIsDemo = config.demoMode || !config.apiUrl.trim();
  const [cards, setCards] = useState<Card[]>(() => (initialIsDemo ? DEMO_CARDS : emptyState()));
  const [messages, setMessages] = useState<ThreadMessage[]>(() =>
    initialIsDemo ? DEMO_MESSAGES : emptyState(),
  );
  const [presence, setPresence] = useState<PresenceNode[]>(() =>
    initialIsDemo ? DEMO_PRESENCE : emptyState(),
  );
  const [standards, setStandards] = useState<Standard[]>(() =>
    initialIsDemo ? DEMO_STANDARDS : emptyState(),
  );
  const [schedules, setSchedules] = useState<Schedule[]>(() =>
    initialIsDemo ? DEMO_SCHEDULES : emptyState(),
  );

  const [showOtherInboxCards, setShowOtherInboxCards] = useState(false);
  const [selectedInboxCardId, setSelectedInboxCardId] = useState<string | null>(null);
  const [reviseCardId, setReviseCardId] = useState<string | null>(null);
  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [wipCap, setWipCap] = useState<WipCapState | undefined>(undefined);
  const [heroDismissed, setHeroDismissed] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [streamStatus, setStreamStatus] = useState<AppStreamStatus>(() => {
    if (initialIsDemo) return 'demo';
    if (config.authMode === 'bearer' && !sessionToken.trim()) return 'auth_required';
    return 'connecting';
  });

  const isDemo = config.demoMode || !config.apiUrl.trim();

  const client = useMemo(() => {
    if (isDemo) return null;
    try {
      return new SnxwBoardClient({
        baseUrl: config.apiUrl,
        token: sessionToken,
        authMode: config.authMode,
      });
    } catch {
      return null;
    }
  }, [isDemo, config.apiUrl, sessionToken, config.authMode]);

  const showToast = useCallback((text: string) => {
    setToast(text);
    setTimeout(() => {
      setToast((curr) => (curr === text ? null : curr));
    }, 3200);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
    }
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
      return;
    }

    let cancelled = false;
    setWipCap(undefined);
    setCards([]);
    setMessages([]);
    setPresence([]);
    setStandards([]);
    setSchedules([]);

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
        if (!cancelled) setStreamStatus(status);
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
            const parsed = JSON.parse(evt.data) as RawCardInput | { card: RawCardInput };
            const rawCard =
              parsed !== null && typeof parsed === 'object' && 'card' in parsed && parsed.card
                ? parsed.card
                : (parsed as RawCardInput);
            const incoming = mapEdgeCard(rawCard);
            setCards((prev) => {
              const exists = prev.some((c) => c.id === incoming.id);
              return exists
                ? prev.map((c) => (c.id === incoming.id ? incoming : c))
                : [incoming, ...prev];
            });
          } else if (evt.event === 'message') {
            const parsed = JSON.parse(evt.data) as RawMessageInput | { message: RawMessageInput };
            const rawMsg =
              parsed !== null &&
              typeof parsed === 'object' &&
              'message' in parsed &&
              parsed.message
                ? parsed.message
                : (parsed as RawMessageInput);
            const incoming = mapEdgeMessage(rawMsg);
            setMessages((prev) => {
              const exists = prev.some((m) => m.id === incoming.id);
              return exists
                ? prev.map((m) => (m.id === incoming.id ? incoming : m))
                : [...prev, incoming];
            });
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
              setPresence((prev) => {
                const exists = prev.some((n) => n.id === incoming.id);
                return exists
                  ? prev.map((n) => (n.id === incoming.id ? incoming : n))
                  : [...prev, incoming];
              });
            }
          }
        } catch {
        }
      },
    });

    return () => {
      cancelled = true;
      sub.close();
    };
  }, [client, config.ownerHandle, config.authMode, sessionToken, showToast]);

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
            prev.map((c) => {
              if (c.id !== cardId) return c;
              const nextEdgeStatus =
                payload.action === 'approve'
                  ? 'done'
                  : payload.action === 'revise'
                    ? 'todo'
                    : 'ready';
              const nextStatus = payload.action === 'approve' ? 'shipped' : 'ready';
              return {
                ...c,
                status: nextStatus,
                edge_status: nextEdgeStatus,
                lease_agent: null,
                lease_expires_at: null,
                version: c.version + 1,
                updated_at: new Date().toISOString(),
              };
            }),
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
          payload.action === 'approve'
            ? 'Card approved and moved to Shipped.'
            : payload.action === 'revise'
              ? payload.promote_to_standard
                ? 'Revision sent and promoted to snxw://standards.'
                : 'Revision feedback dispatched.'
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
        setCards((prev) =>
          prev.some((c) => c.id === created.id)
            ? prev.map((c) => (c.id === created.id ? created : c))
            : [created, ...prev],
        );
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
        setMessages((prev) =>
          prev.some((m) => m.id === created.id)
            ? prev.map((m) => (m.id === created.id ? created : m))
            : [...prev, created],
        );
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
    try {
      localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(next));
    } catch {
    }
    if (newToken !== undefined) {
      setSessionToken(newToken);
      try {
        sessionStorage.setItem(TOKEN_SESSION_KEY, newToken);
      } catch {
      }
    }
    showToast(next.demoMode || !next.apiUrl ? 'Demo Mode active.' : 'Connected to edge API.');
  };

  const handleClearToken = () => {
    setSessionToken('');
    try {
      sessionStorage.removeItem(TOKEN_SESSION_KEY);
    } catch {
    }
    showToast('Session token cleared.');
  };

  const handleResetDemo = () => {
    setCards(DEMO_CARDS);
    setMessages(DEMO_MESSAGES);
    setPresence(DEMO_PRESENCE);
    setStandards(DEMO_STANDARDS);
    setSchedules(DEMO_SCHEDULES);
    handleClearToken();
    handleSaveConfig(DEFAULT_CONNECTION_CONFIG);
  };

  const handleConnectEdgeFromHero = () => {
    const next: ConnectionConfig = {
      ...config,
      apiUrl: config.apiUrl.trim() || 'https://api.snxwboard.app',
      demoMode: false,
    };
    setConfig(next);
    try {
      localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(next));
    } catch {
    }
    setActiveTab('standards');
  };

  const activePresenceCount = presence.filter((n) => n.status !== 'offline').length;
  const availableHandles = useMemo(() => presence.map((p) => p.handle), [presence]);

  const tabs: { id: SurfaceTab; label: string; count?: number; icon: typeof Inbox }[] = [
    { id: 'inbox', label: 'Review Inbox', count: needsYouCards.length, icon: Inbox },
    { id: 'board', label: 'Delivery Board', count: cards.length, icon: Kanban },
    { id: 'fleet', label: 'Fleet & Cron', count: activePresenceCount, icon: Radio },
    { id: 'standards', label: 'Standards', count: standards.length, icon: BookOpen },
  ];

  return (
    <div className="altitude-canvas text-ink min-h-screen pb-20 md:pb-10">
      <div className="altitude-horizon w-full" aria-hidden="true" />

      <header className="surface-header sticky top-0 z-30 border-b backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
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
                streamStatus === 'auth_error' || streamStatus === 'auth_required'
                  ? 'inline-flex'
                  : 'hidden sm:inline-flex'
              } items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                streamStatus === 'connected'
                  ? 'signal-shipped'
                  : streamStatus === 'demo'
                    ? 'signal-running'
                    : streamStatus === 'auth_error'
                      ? 'signal-failed'
                      : 'signal-needs-you'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  streamStatus === 'connected'
                    ? 'dot-shipped'
                    : streamStatus === 'demo'
                      ? 'dot-running'
                      : streamStatus === 'auth_error'
                        ? 'dot-failed'
                        : 'dot-needs-you animate-pulse'
                }`}
              />
              {streamStatus === 'demo'
                ? 'Demo Mode (sample)'
                : streamStatus === 'connected'
                  ? 'Live SSE'
                  : streamStatus === 'auth_required'
                    ? 'Sign in required'
                    : streamStatus === 'auth_error'
                      ? 'Signed out / token rejected'
                      : streamStatus}
            </span>
          </div>

          <nav aria-label="Primary" className="hidden items-center gap-1.5 md:flex">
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
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                    isActive
                      ? 'btn-secondary'
                      : 'text-ink-secondary hover:bg-[var(--bg-surface-muted)]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{tab.label}</span>
                  {tab.count !== undefined && (
                    <span
                      className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] ${
                        tab.id === 'inbox' && tab.count > 0
                          ? 'signal-needs-you border font-semibold'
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
          </nav>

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
          </div>
        </div>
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
        className="surface-header fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t backdrop-blur-md md:hidden"
      >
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
              <span>{tab.label.split(' ')[0]}</span>
            </button>
          );
        })}
      </nav>

      {toast && (
        <div
          role="status"
          className="btn-secondary fixed right-4 bottom-20 z-40 rounded-xl px-4 py-2.5 text-xs font-medium shadow-lg md:bottom-6"
        >
          {toast}
        </div>
      )}

      {paletteOpen && (
        <ChunkLoadErrorBoundary label="Command Palette">
          <Suspense fallback={<ModalLoadingOverlay label="Opening Command Palette…" />}>
            <CommandPalette
              open={paletteOpen}
              onClose={() => setPaletteOpen(false)}
              cards={cards}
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

export default App;
