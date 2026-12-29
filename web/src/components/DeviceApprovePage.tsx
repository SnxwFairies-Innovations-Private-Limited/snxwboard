import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Loader2, ShieldAlert, ShieldCheck, XCircle } from 'lucide-react';
import { ApiError, SnxwBoardClient, getApiErrorMessage } from '../lib/api';
import { defaultApiUrl, resolveApiTransportUrl } from '../lib/snxwbox';
import type { AuthMe, DeviceAuthInfo } from '../lib/types';
import { SignInScreen } from './SignInScreen';

const SCOPE_LABELS: Record<string, string> = {
  presence: 'Sync presence and heartbeats',
  ops_events: 'Send signed ops events',
  inbox_sync: 'Sync inbox messages',
  mcp_read_write: 'Use hosted MCP tools',
  standards_read: 'Read team standards',
};

function formatRequestAge(iso: string | undefined): string {
  if (!iso) return 'just now';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return 'just now';
  const ageMs = Date.now() - parsed;
  if (ageMs < 60_000) return `${Math.max(1, Math.round(ageMs / 1000))}s ago`;
  if (ageMs < 3_600_000) return `${Math.round(ageMs / 60_000)}m ago`;
  return `${Math.round(ageMs / 3_600_000)}h ago`;
}

function initialCode(): string {
  if (typeof window === 'undefined') return '';
  return new URLSearchParams(window.location.search).get('code')?.trim() ?? '';
}

export function DeviceApprovePage() {
  const apiUrl = useMemo(() => resolveApiTransportUrl(defaultApiUrl()), []);
  const client = useMemo(() => new SnxwBoardClient({ baseUrl: apiUrl, authMode: 'bearer' }), [apiUrl]);

  const [code, setCode] = useState(initialCode);
  const [codeInput, setCodeInput] = useState(initialCode);
  const [authState, setAuthState] = useState<'checking' | 'authenticated' | 'unauthenticated'>('checking');
  const [me, setMe] = useState<AuthMe | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [info, setInfo] = useState<DeviceAuthInfo | null>(null);
  const [infoLoading, setInfoLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);
  const [outcome, setOutcome] = useState<'approved' | 'denied' | null>(null);
  const [approvedHandle, setApprovedHandle] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void client
      .getAuthMe()
      .then((identity) => {
        if (cancelled) return;
        setMe(identity);
        setAuthState('authenticated');
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          setAuthState('unauthenticated');
          return;
        }
        setAuthNotice('Could not reach snxwboard. Check your connection and try again.');
        setAuthState('unauthenticated');
      });
    return () => {
      cancelled = true;
    };
  }, [client]);

  useEffect(() => {
    if (authState !== 'authenticated' || !code) {
      setInfo(null);
      return;
    }
    let cancelled = false;
    setInfoLoading(true);
    setError(null);
    setOutcome(null);
    void client
      .getDeviceAuthInfo(code)
      .then((result) => {
        if (cancelled) return;
        setInfo(result);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 410) {
          setError('This code has expired. Run snxw login again on your device for a new code.');
        } else if (err instanceof ApiError && err.status === 404) {
          setError('This device code was not found or was already handled.');
        } else if (err instanceof ApiError && err.status === 403) {
          setError('Sign in with an owner or admin browser session to approve a device.');
        } else {
          setError(getApiErrorMessage(err) ?? 'Could not check this device code.');
        }
        setInfo(null);
      })
      .finally(() => {
        if (!cancelled) setInfoLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [authState, client, code]);

  const submitCode = (event: React.FormEvent) => {
    event.preventDefault();
    const next = codeInput.trim();
    if (!next) return;
    setCode(next);
    setError(null);
    setOutcome(null);
  };

  const approve = async () => {
    if (!code || busy) return;
    setBusy('approve');
    setError(null);
    try {
      const result = await client.approveDeviceAuth(code);
      setApprovedHandle(result.device.handle);
      setOutcome('approved');
    } catch (err) {
      if (err instanceof ApiError && err.status === 410) {
        setError('This code has expired. Run snxw login again on your device for a new code.');
      } else {
        setError(getApiErrorMessage(err) ?? 'Could not approve this device.');
      }
    } finally {
      setBusy(null);
    }
  };

  const deny = async () => {
    if (!code || busy) return;
    setBusy('deny');
    setError(null);
    try {
      await client.denyDeviceAuth(code);
      setOutcome('denied');
    } catch (err) {
      setError(getApiErrorMessage(err) ?? 'Could not deny this device.');
    } finally {
      setBusy(null);
    }
  };

  if (authState === 'checking') {
    return (
      <div className="altitude-canvas text-ink flex min-h-screen items-center justify-center">
        <p role="status" className="text-ink-muted flex items-center gap-2 text-sm">
          <Loader2 className="h-4 w-4 animate-spin" />
          Checking your session…
        </p>
      </div>
    );
  }

  if (authState === 'unauthenticated') {
    return (
      <SignInScreen
        apiUrl={apiUrl}
        notice={authNotice}
        onTokenSubmit={() =>
          setAuthNotice('Device approval needs a Google or GitHub browser sign-in.')
        }
      />
    );
  }

  return (
    <div className="altitude-canvas text-ink min-h-screen">
      <header className="surface-header sticky top-0 z-30 border-b backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-2.5 sm:px-6">
          <div className="flex items-center gap-2.5">
            <span className="brand-mark inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] font-mono text-xs font-bold">
              S
            </span>
            <span className="text-ink font-mono text-sm font-semibold tracking-tight">snxwboard</span>
          </div>
          <span className="signal-running inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium">
            <ShieldCheck className="h-3.5 w-3.5" />
            {me?.handle ?? 'Signed in'}
          </span>
        </div>
      </header>

      <main className="mx-auto flex min-h-[calc(100vh-64px)] max-w-xl flex-col items-center justify-center px-5 py-12">
        <div className="surface-panel w-full rounded-3xl border p-7 shadow-sm sm:p-9">
          {outcome === 'approved' ? (
            <div className="space-y-4 text-center">
              <CheckCircle2 className="signal-shipped mx-auto h-10 w-10" />
              <h1 className="text-ink text-2xl font-semibold tracking-tight">Device connected!</h1>
              <p className="text-ink-secondary text-sm leading-relaxed">
                You can return to your terminal — or open your board.
                {approvedHandle && (
                  <>
                    {' '}
                    Device handle: <code className="font-mono text-xs">{approvedHandle}</code>.
                  </>
                )}
              </p>
              <a
                href="/"
                className="btn-cruising inline-flex items-center justify-center rounded-xl px-5 py-2.5 text-sm font-semibold"
              >
                Open your board
              </a>
            </div>
          ) : outcome === 'denied' ? (
            <div className="space-y-4 text-center">
              <XCircle className="signal-failed mx-auto h-10 w-10" />
              <h1 className="text-ink text-2xl font-semibold tracking-tight">Device denied</h1>
              <p className="text-ink-secondary text-sm leading-relaxed">
                The sign-in request was denied. You can close this page.
              </p>
            </div>
          ) : (
            <div className="space-y-6">
              <div className="space-y-2 text-center">
                <span className="brand-mark mx-auto inline-flex h-12 w-12 items-center justify-center rounded-2xl font-mono text-lg font-bold">
                  S
                </span>
                <h1 className="text-ink pt-2 text-2xl font-semibold tracking-tight">Connect this device</h1>
                <p className="text-ink-secondary text-sm leading-relaxed">
                  Approve the terminal request to connect your machine to this workspace.
                </p>
              </div>

              {!code ? (
                <form onSubmit={submitCode} className="space-y-3">
                  <label htmlFor="device-code" className="text-ink-secondary block text-xs font-medium">
                    Device code
                  </label>
                  <input
                    id="device-code"
                    type="text"
                    value={codeInput}
                    onChange={(event) => setCodeInput(event.target.value)}
                    placeholder="SNXW-XXXX-XXXX"
                    autoComplete="off"
                    spellCheck={false}
                    className="field-input w-full rounded-xl border px-3 py-2.5 font-mono text-sm uppercase"
                  />
                  <button
                    type="submit"
                    disabled={!codeInput.trim()}
                    className="btn-cruising inline-flex w-full items-center justify-center rounded-xl px-4 py-2.5 text-sm font-semibold disabled:opacity-50"
                  >
                    Continue
                  </button>
                </form>
              ) : infoLoading ? (
                <p role="status" className="text-ink-muted flex items-center justify-center gap-2 text-sm">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Checking device code…
                </p>
              ) : info ? (
                <div className="space-y-4">
                  <div
                    role="note"
                    className="signal-needs-you flex items-start gap-2 rounded-xl border px-3.5 py-3 text-xs leading-relaxed"
                  >
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>
                      Only approve if you ran <code className="font-mono">snxw login</code> on this machine and
                      the code matches your terminal.
                    </span>
                  </div>
                  {info.replaces_device && (
                    <p role="alert" className="signal-needs-you rounded-xl border px-3.5 py-2.5 text-xs">
                      This will replace the existing device {info.replaces_device.device_name} (
                      <code className="font-mono">{info.replaces_device.handle}</code>).
                    </p>
                  )}
                  <dl className="surface-muted grid gap-2 rounded-2xl border p-4 text-xs sm:grid-cols-2">
                    <div>
                      <dt className="text-ink-muted">Device</dt>
                      <dd className="text-ink font-medium">{info.device_name}</dd>
                    </div>
                    <div>
                      <dt className="text-ink-muted">OS / Arch</dt>
                      <dd className="text-ink font-mono">
                        {info.os || 'unknown'}
                        {info.arch ? ` / ${info.arch}` : ''}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-ink-muted">Machine ID</dt>
                      <dd className="text-ink truncate font-mono">{info.machine_id}</dd>
                    </div>
                    <div>
                      <dt className="text-ink-muted">Code</dt>
                      <dd className="text-ink font-mono">{code}</dd>
                    </div>
                    <div>
                      <dt className="text-ink-muted">Requested</dt>
                      <dd className="text-ink font-mono">{formatRequestAge(info.created_at)}</dd>
                    </div>
                  </dl>

                  <div className="surface-muted rounded-2xl border p-4">
                    <p className="text-ink text-xs font-semibold">This device will be able to:</p>
                    <ul className="text-ink-secondary mt-2 space-y-1.5 text-xs">
                      {info.scopes.map((scope) => (
                        <li key={scope}>• {SCOPE_LABELS[scope] ?? scope}</li>
                      ))}
                    </ul>
                    <p className="text-ink-muted mt-3 text-[11px] leading-relaxed">
                      Device tokens cannot approve review cards, write standards, or manage connected devices.
                    </p>
                  </div>

                  <div className="flex flex-col gap-2 sm:flex-row">
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void approve()}
                      className="btn-cruising inline-flex flex-1 items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold disabled:opacity-50"
                    >
                      {busy === 'approve' && <Loader2 className="h-4 w-4 animate-spin" />}
                      Approve this device
                    </button>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void deny()}
                      className="btn-secondary inline-flex flex-1 items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold disabled:opacity-50"
                    >
                      {busy === 'deny' && <Loader2 className="h-4 w-4 animate-spin" />}
                      Deny
                    </button>
                  </div>
                </div>
              ) : null}

              {error && (
                <p role="alert" className="signal-needs-you rounded-xl border px-3.5 py-2.5 text-xs">
                  {error}
                </p>
              )}

              {code && (
                <button
                  type="button"
                  onClick={() => {
                    setCode('');
                    setCodeInput('');
                    setInfo(null);
                    setError(null);
                    setOutcome(null);
                  }}
                  className="text-ink-muted mx-auto block text-xs underline"
                >
                  Use a different code
                </button>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
