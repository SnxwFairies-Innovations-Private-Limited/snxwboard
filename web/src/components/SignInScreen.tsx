import { useState } from 'react';
import { ArrowRight, Github, KeyRound, Loader2, ShieldCheck } from 'lucide-react';
import { resolveApiTransportUrl } from '../lib/snxwbox';
import { StagingBanner } from './StagingBanner';

export interface SignInScreenProps {
  apiUrl: string;
  checking?: boolean;
  notice?: string | null;
  isStaging?: boolean;
  onTokenSubmit: (token: string) => void;
}

function GoogleIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4" aria-hidden="true">
      <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.75h3.57c2.09-1.93 3.28-4.77 3.28-8.07z" />
      <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.75c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
      <path fill="#FBBC05" d="M5.84 14.12A6.97 6.97 0 0 1 5.48 12c0-.74.13-1.45.36-2.12V7.04H2.18A10.98 10.98 0 0 0 1 12c0 1.77.42 3.45 1.18 4.96l3.66-2.84z" />
      <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.04l3.66 2.84C6.71 7.31 9.14 5.38 12 5.38z" />
    </svg>
  );
}

export function SignInScreen({ apiUrl, checking, notice, isStaging, onTokenSubmit }: SignInScreenProps) {
  const [token, setToken] = useState('');
  const base = resolveApiTransportUrl(apiUrl);
  const nextPath =
    typeof window !== 'undefined'
      ? `${window.location.pathname}${window.location.search}`
      : '/';
  const next = encodeURIComponent(nextPath || '/');
  const googleHref = `${base}/v1/auth/google/start?next=${next}`;
  const githubHref = `${base}/v1/auth/github/start?next=${next}`;

  return (
    <div className="altitude-canvas text-ink min-h-screen">
      <header className="surface-header sticky top-0 z-30 border-b backdrop-blur-md">
        {isStaging && <StagingBanner />}
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-2.5 sm:px-6">
          <div className="flex items-center gap-2.5">
            <span className="brand-mark inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] font-mono text-xs font-bold">
              S
            </span>
            <span className="text-ink font-mono text-sm font-semibold tracking-tight">snxwboard</span>
          </div>
          <span className="signal-running inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium">
            <span className="dot-running h-1.5 w-1.5 rounded-full" />
            Sign in required
          </span>
        </div>
      </header>

      <main className="mx-auto flex min-h-[calc(100vh-64px)] max-w-lg flex-col items-center justify-center px-5 py-12">
        <div className="surface-panel w-full rounded-3xl border p-7 shadow-sm sm:p-9">
          <div className="space-y-2 text-center">
            <span className="brand-mark mx-auto inline-flex h-12 w-12 items-center justify-center rounded-2xl font-mono text-lg font-bold">
              S
            </span>
            <h1 className="text-ink pt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
              Connect to your board
            </h1>
            <p className="text-ink-secondary text-sm leading-relaxed">
              Sign in with Google or GitHub to open your instant hosted workspace — no self-hosting required.
            </p>
          </div>

          {notice && (
            <p role="alert" className="signal-needs-you mt-5 rounded-xl border px-3.5 py-2.5 text-xs">
              {notice}
            </p>
          )}

          <div className="mt-7 space-y-3">
            <a
              href={googleHref}
              className="surface-panel text-ink flex w-full items-center justify-center gap-2.5 rounded-xl border px-4 py-3 text-sm font-semibold transition hover:opacity-90"
            >
              <GoogleIcon />
              Sign in with Google
            </a>
            <a
              href={githubHref}
              className="btn-secondary flex w-full items-center justify-center gap-2.5 rounded-xl px-4 py-3 text-sm font-semibold transition hover:opacity-90"
            >
              <Github className="h-4 w-4" />
              Sign in with GitHub
            </a>
          </div>

          {checking ? (
            <p role="status" className="text-ink-muted mt-5 flex items-center justify-center gap-2 text-xs">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Checking your session…
            </p>
          ) : (
            <p className="text-ink-muted mt-5 flex items-center justify-center gap-1.5 text-center text-[11px]">
              <ShieldCheck className="h-3.5 w-3.5" />
              Your workspace is isolated to your account. Team access stays invite-only.
            </p>
          )}

          <details className="surface-muted mt-6 rounded-xl border px-3.5 py-3 text-xs">
            <summary className="text-ink-secondary flex cursor-pointer items-center gap-1.5 font-medium">
              <KeyRound className="h-3.5 w-3.5" />
              Advanced: API Token
            </summary>
            <form
              className="mt-3 space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                const trimmed = token.trim();
                if (!trimmed) return;
                onTokenSubmit(trimmed);
                setToken('');
              }}
            >
              <input
                type="password"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder="Paste bearer token for CLI/agent access"
                aria-label="API token"
                autoComplete="off"
                spellCheck={false}
                className="field-input w-full rounded-lg border px-3 py-2 font-mono text-xs"
              />
              <button
                type="submit"
                disabled={!token.trim()}
                className="btn-cruising inline-flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold disabled:opacity-50"
              >
                Use token <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </form>
          </details>
        </div>
      </main>
    </div>
  );
}
