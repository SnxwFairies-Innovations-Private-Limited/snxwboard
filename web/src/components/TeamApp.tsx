import { useCallback, useEffect, useMemo, useState } from 'react';
import { LogOut, Moon, Sun } from 'lucide-react';
import { App } from '../App';
import { ApiError, getApiErrorMessage, SnxwBoardClient } from '../lib/api';
import { isSnxwboxStaging, resolveApiTransportUrl, withStagingTitle } from '../lib/snxwbox';
import { safeStorageGet, safeStorageSet, THEME_STORAGE_KEY } from '../lib/storage';
import { readInviteCode, teamApiUrl, type Me } from '../lib/team';
import type { StreamStatus, ThemeMode } from '../lib/types';
import { useCompanyTasks } from '../lib/useCompanyTasks';
import { CompanyTasksView } from './CompanyTasksView';
import { MyWorkView } from './MyWorkView';
import { StagingBanner } from './StagingBanner';
import { Toast, useToast } from './Toast';

const TEAM_TOKEN_KEY = 'snxwboard.team.token.v1';

export function TeamApp() {
  const [token, setToken] = useState(() => safeStorageGet('local', TEAM_TOKEN_KEY));
  const [invite, setInvite] = useState(() => readInviteCode(window.location.hash));
  const [inviteCheck, setInviteCheck] = useState<{ person: string | null; used?: boolean } | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [message, setMessage] = useState('');
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);

  const client = useMemo(
    () => new SnxwBoardClient({ baseUrl: resolveApiTransportUrl(teamApiUrl()), token: token ?? undefined }),
    [token],
  );

  const forget = useCallback((text: string) => {
    safeStorageSet('local', TEAM_TOKEN_KEY, null);
    setToken(null);
    setMe(null);
    setMessage(text);
  }, []);

  const clearInvite = useCallback(() => {
    window.history.replaceState(null, '', window.location.pathname);
    setInvite(null);
    setInviteCheck(null);
    setMessage('');
  }, []);

  const loadMe = useCallback(async () => {
    if (!token) return;
    try {
      const next = await client.getMe();
      setOffline(false);
      setMe((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        forget(
          readInviteCode(window.location.hash) ? '' : 'You are signed out. Ask your admin for a new sign-in link.',
        );
      } else {
        setOffline(true);
      }
    }
  }, [client, token, forget]);

  useEffect(() => {
    document.title = isSnxwboxStaging() ? withStagingTitle('My board') : 'My board';
  }, []);
  useEffect(() => void loadMe(), [loadMe]);
  useEffect(() => {
    const onHash = () => setInvite(readInviteCode(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const checkInvite = useCallback(async () => {
    if (!me || !invite) return;
    setInviteCheck(null);
    const replaced = () => readInviteCode(window.location.hash) !== invite;
    try {
      const person = await client.checkInvite(invite);
      if (replaced()) return;
      if (person === me.person) clearInvite();
      else setInviteCheck({ person });
    } catch (error) {
      if (!replaced()) setInviteCheck({ person: null, used: error instanceof ApiError && error.status === 404 });
    }
  }, [client, invite, me, clearInvite]);
  useEffect(() => void checkInvite(), [checkInvite]);

  const accept = async () => {
    if (!invite) return;
    setBusy(true);
    setMessage('');
    try {
      const next = await client.acceptInvite(invite);
      safeStorageSet('local', TEAM_TOKEN_KEY, next);
      if (token) void client.signOut().catch(() => undefined);
      clearInvite();
      setMe(null);
      setToken(next);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404 && !me) clearInvite();
      setMessage(getApiErrorMessage(error) ?? 'Could not sign in. Check your internet connection and try again.');
    }
    setBusy(false);
  };

  const signOut = useCallback(async () => {
    try {
      await client.signOut();
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) {
        return 'Could not sign out. Check your internet connection and try again.';
      }
    }
    forget('You are signed out.');
    return null;
  }, [client, forget]);

  if (me && token && !invite) {
    if (me.board_view === 'full') {
      return (
        <App
          initialConfig={{ apiUrl: teamApiUrl(), authMode: 'bearer', ownerHandle: me.handle, localDaemonUrl: '', demoMode: false }}
          initialToken={token}
          initialTab="tasks"
          onSignOut={signOut}
          onSessionCheck={loadMe}
        />
      );
    }
    return <TeamBoard me={me} client={client} onSessionCheck={loadMe} onSignOut={signOut} />;
  }

  return (
    <div className="altitude-canvas text-ink min-h-screen">
      {isSnxwboxStaging() && <StagingBanner />}
      <main className="mx-auto flex min-h-[80vh] max-w-md flex-col items-center justify-center gap-5 px-6 text-center">
        <span className="brand-mark inline-flex h-14 w-14 items-center justify-center rounded-2xl font-mono text-2xl font-bold">S</span>
        {me && invite && inviteCheck ? (
          <>
            <h1 className="text-2xl font-semibold">
              {inviteCheck.person
                ? `This link is for ${inviteCheck.person}`
                : inviteCheck.used
                  ? 'This link was already used or has expired'
                  : 'This link could not be checked'}
            </h1>
            <p className="text-ink-secondary text-lg">
              This device is signed in as {me.person ?? me.handle}.
              {!inviteCheck.person && !inviteCheck.used && ' Check your internet connection.'}
            </p>
            {message && (
              <p role="alert" className="signal-needs-you w-full rounded-xl border px-4 py-3 text-base">
                {message}
              </p>
            )}
            {!inviteCheck.used && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void (inviteCheck.person ? accept() : checkInvite())}
                className="btn-cruising w-full rounded-xl px-6 py-3.5 text-lg font-semibold disabled:opacity-60"
              >
                {busy ? 'Opening…' : inviteCheck.person ? `Sign in as ${inviteCheck.person}` : 'Try again'}
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={clearInvite}
              className="surface-muted text-ink-secondary w-full rounded-xl border px-6 py-3.5 text-lg font-semibold"
            >
              Continue as {me.person ?? me.handle}
            </button>
          </>
        ) : token ? (
          offline ? (
            <>
              <p className="text-lg">Your board could not be reached. Check your internet connection.</p>
              <button type="button" onClick={() => void loadMe()} className="btn-cruising w-full rounded-xl px-6 py-3.5 text-lg font-semibold">
                Try again
              </button>
            </>
          ) : (
            <p role="status" className="text-ink-secondary text-lg">
              Opening your board…
            </p>
          )
        ) : (
          <>
            <h1 className="text-2xl font-semibold">Your task board</h1>
            {message && (
              <p role="alert" className="signal-needs-you w-full rounded-xl border px-4 py-3 text-base">
                {message}
              </p>
            )}
            {invite ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void accept()}
                className="btn-cruising w-full rounded-xl px-6 py-3.5 text-lg font-semibold disabled:opacity-60"
              >
                {busy ? 'Opening…' : 'Open my board'}
              </button>
            ) : (
              !message && <p className="text-ink-secondary text-lg">Open the sign-in link that your admin sent you.</p>
            )}
          </>
        )}
      </main>
    </div>
  );
}

interface TeamBoardProps {
  me: Me;
  client: SnxwBoardClient;
  onSessionCheck: () => Promise<void>;
  onSignOut: () => Promise<string | null>;
}

function TeamBoard({ me, client, onSessionCheck, onSignOut }: TeamBoardProps) {
  const [theme, setTheme] = useState<ThemeMode>(() =>
    document.documentElement.classList.contains('dark') ? 'dark' : 'light',
  );
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const { toast, showToast, hideToast } = useToast();
  const state = useCompanyTasks({
    client,
    enabled: true,
    connected: status === 'connected',
    ownerHandle: me.handle,
    showToast,
  });
  const { onRemoteChange } = state;

  useEffect(() => {
    const stream = client.subscribeInboxStream({
      handle: me.handle,
      onStatusChange: (next) => {
        setStatus(next);
        if (next === 'auth_error' || next === 'connected') void onSessionCheck();
      },
      onEvent: (event) => {
        if (event.event === 'company_tasks') onRemoteChange();
      },
    });
    return () => stream.close();
  }, [client, me.handle, me.board_view, onRemoteChange, onSessionCheck]);

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.classList.toggle('dark', next === 'dark');
    safeStorageSet('local', THEME_STORAGE_KEY, next);
    setTheme(next);
  };

  return (
    <div className="altitude-canvas text-ink min-h-screen pb-24">
      <header className="surface-header sticky top-0 z-30 border-b backdrop-blur-md">
        {isSnxwboxStaging() && <StagingBanner />}
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
          <span className="text-ink truncate text-base font-semibold">{me.person ?? me.handle}</span>
          <div className="flex items-center gap-2">
            {(status === 'reconnecting' || status === 'closed') && (
              <span className="signal-needs-you rounded-full border px-2.5 py-0.5 text-xs">Reconnecting…</span>
            )}
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Use light colours' : 'Use dark colours'}
              className="surface-muted text-ink-secondary inline-flex h-11 w-11 items-center justify-center rounded-xl border"
            >
              {theme === 'dark' ? <Sun className="h-5 w-5" /> : <Moon className="h-5 w-5" />}
            </button>
            <button
              type="button"
              onClick={() => void onSignOut().then((problem) => problem && showToast(problem))}
              className="surface-muted text-ink-secondary inline-flex h-11 items-center gap-2 rounded-xl border px-3 text-sm font-medium"
            >
              <LogOut className="h-4 w-4" /> Sign out
            </button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        {me.board_view === 'mine' ? (
          <MyWorkView person={me.person ?? me.handle} state={state} />
        ) : (
          <CompanyTasksView state={state} showToast={showToast} teamApi={null} linkOrigin={null} isDemo={false} />
        )}
      </main>
      <Toast toast={toast} onHide={hideToast} />
    </div>
  );
}
