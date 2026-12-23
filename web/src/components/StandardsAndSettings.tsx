import { useRef, useState } from 'react';
import {
  Activity,
  BookOpen,
  Download,
  KeyRound,
  Plus,
  Radio,
  RotateCcw,
  Save,
  Server,
  Trash2,
} from 'lucide-react';
import { isStreamDisconnected, SnxwBoardClient } from '../lib/api';
import { sanitizeApiBaseUrl } from '../lib/security';
import { defaultApiUrl, resolveApiTransportUrl } from '../lib/snxwbox';
import { SafeText } from './SafeText';
import type {
  AppStreamStatus,
  AuthMode,
  Card,
  ConnectionConfig,
  CreateStandardPayload,
  Standard,
} from '../lib/types';

export interface StandardsAndSettingsProps {
  standards: Standard[];
  cards: Card[];
  config: ConnectionConfig;
  hasToken: boolean;
  streamStatus: AppStreamStatus;
  onCreateStandard: (payload: CreateStandardPayload) => Promise<void>;
  onSaveConfig: (next: ConnectionConfig, newToken?: string) => void;
  onClearToken: () => void;
  onResetDemo: () => void;
}

function escapeCsvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function validateOptionalUrl(
  raw: string,
  label: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, url: '' };
  const safe = sanitizeApiBaseUrl(trimmed);
  return safe ? { ok: true, url: safe } : { ok: false, error: label + ' must be a valid http:// or https:// URL.' };
}

const STREAM_LABEL: Record<AppStreamStatus, string> = {
  demo: 'Zero-Config Demo Mode',
  connected: 'Connected (Live SSE)',
  auth_required: 'Sign in required',
  auth_error: 'Signed out / token rejected',
  connecting: 'Stream: connecting',
  reconnecting: 'Stream: reconnecting',
  closed: 'Stream: closed',
};

function triggerDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function StandardsAndSettings({
  standards,
  cards,
  config,
  hasToken,
  streamStatus,
  onCreateStandard,
  onSaveConfig,
  onClearToken,
  onResetDemo,
}: StandardsAndSettingsProps) {
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('delivery');
  const [body, setBody] = useState('');
  const [savingStd, setSavingStd] = useState(false);

  const [draftConfig, setDraftConfig] = useState<ConnectionConfig>(config);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [healthMessage, setHealthMessage] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const tokenInputRef = useRef<HTMLInputElement | null>(null);

  const handleAddStandard = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !body.trim()) return;
    setSavingStd(true);
    try {
      await onCreateStandard({
        title: title.trim(),
        category: category.trim() || 'general',
        body: body.trim(),
      });
      setTitle('');
      setBody('');
    } finally {
      setSavingStd(false);
    }
  };

  const handleExportJson = () => {
    const payload = JSON.stringify(
      {
        exported_at: new Date().toISOString(),
        standards,
        cards,
      },
      null,
      2,
    );
    triggerDownload('snxwboard-export.json', payload, 'application/json');
  };

  const handleExportCsv = () => {
    const headers = ['id', 'uri', 'tags', 'title', 'body', 'created_by', 'updated_at'];
    const rows = standards.map((s) =>
      [s.id, s.uri, s.tags.join(';'), s.title, s.body, s.created_by, s.updated_at]
        .map((cell) => escapeCsvCell(cell))
        .join(','),
    );
    triggerDownload('snxwboard-standards.csv', [headers.join(','), ...rows].join('\n'), 'text/csv');
  };

  const handleCheckHealth = async () => {
    const cleaned = sanitizeApiBaseUrl(draftConfig.apiUrl);
    if (!cleaned) {
      setHealthMessage('Enter a valid http:// or https:// API URL first.');
      return;
    }
    setHealthMessage('Checking /health...');
    try {
      const client = new SnxwBoardClient({
        baseUrl: resolveApiTransportUrl(cleaned),
        authMode: draftConfig.authMode,
      });
      const res = await client.checkHealth();
      setHealthMessage(
        res.ok ? `Reachable: ${res.service}` : 'Endpoint responded without ok=true.',
      );
    } catch {
      setHealthMessage('Could not reach /health. Verify URL and edge CORS_ALLOWED_ORIGINS.');
    }
  };

  const handleSaveSettings = (e: React.FormEvent) => {
    e.preventDefault();
    setValidationError(null);

    const apiCheck = validateOptionalUrl(draftConfig.apiUrl, 'Backend API URL');
    if (!apiCheck.ok) {
      setValidationError(apiCheck.error);
      return;
    }

    const daemonCheck = validateOptionalUrl(draftConfig.localDaemonUrl, 'Local daemon URL');
    if (!daemonCheck.ok) {
      setValidationError(daemonCheck.error);
      return;
    }

    const rawToken = tokenInputRef.current?.value.trim() ?? '';
    if (tokenInputRef.current) {
      tokenInputRef.current.value = '';
    }

    const next: ConnectionConfig = {
      ...draftConfig,
      apiUrl: apiCheck.url,
      ownerHandle: draftConfig.ownerHandle.trim() || '@owner',
      localDaemonUrl: daemonCheck.url,
      demoMode: apiCheck.url === '' ? true : draftConfig.demoMode,
    };
    setDraftConfig(next);
    onSaveConfig(next, rawToken || undefined);
    setSavedNotice(true);
    setTimeout(() => setSavedNotice(false), 2000);
  };

  return (
    <section aria-label="Standards and Settings" className="grid gap-8 lg:grid-cols-12">
      <div className="space-y-4 lg:col-span-7">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <BookOpen className="text-ink-muted h-5 w-5" />
            <div>
              <h1 className="text-ink text-lg font-semibold tracking-tight">snxw://standards</h1>
              <p className="text-ink-muted text-xs">
                Human-only rules (owner/admin) promoted from revision feedback and shared via MCP.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleExportCsv}
              className="surface-panel text-ink-secondary inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition hover:opacity-90"
            >
              <Download className="h-3.5 w-3.5" />
              CSV
            </button>
            <button
              type="button"
              onClick={handleExportJson}
              className="surface-panel text-ink-secondary inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition hover:opacity-90"
            >
              <Download className="h-3.5 w-3.5" />
              JSON
            </button>
          </div>
        </div>

        <form
          onSubmit={(e) => void handleAddStandard(e)}
          className="surface-panel space-y-3 rounded-2xl border p-4"
        >
          <div className="grid gap-3 sm:grid-cols-3">
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="New standard title"
              className="field-input rounded-lg border px-3 py-2 text-xs sm:col-span-2"
            />
            <input
              type="text"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="Tag (e.g. delivery)"
              className="field-input rounded-lg border px-3 py-2 text-xs"
            />
          </div>
          <textarea
            rows={2}
            required
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Write the exact rule agents must follow..."
            className="field-input w-full rounded-lg border px-3 py-2 text-xs"
          />
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={savingStd}
              className="btn-secondary inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              Save Standard
            </button>
          </div>
        </form>

        <div className="space-y-3">
          {standards.map((std) => (
            <article key={std.id} className="surface-panel rounded-2xl border p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <code className="signal-running rounded border px-1.5 py-0.5 font-mono text-xs font-medium">
                  {std.uri}
                </code>
                <div className="flex flex-wrap items-center gap-1.5">
                  {std.tags.length > 0 ? (
                    std.tags.map((tag) => (
                      <span
                        key={tag}
                        className="surface-muted text-ink-secondary rounded-full border px-2 py-0.5 font-mono text-[11px]"
                      >
                        {tag}
                      </span>
                    ))
                  ) : (
                    <span className="surface-muted text-ink-secondary rounded-full border px-2 py-0.5 text-[11px]">
                      {std.category}
                    </span>
                  )}
                </div>
              </div>
              <h3 className="text-ink mt-2 text-sm font-semibold">{std.title}</h3>
              <p className="text-ink-secondary mt-1 text-xs leading-relaxed">
                <SafeText text={std.body} />
              </p>
            </article>
          ))}
          {standards.length === 0 && (
            <div className="surface-panel rounded-2xl border border-dashed p-6 text-center">
              <p className="text-ink-muted text-xs">
                {isStreamDisconnected(streamStatus)
                  ? 'Connect from Settings to load live standards. Sample data is only shown in Demo Mode.'
                  : 'No active standards yet.'}
              </p>
            </div>
          )}
        </div>
      </div>

      <div className="space-y-4 lg:col-span-5">
        <div className="flex items-center gap-2.5">
          <Server className="text-ink-muted h-5 w-5" />
          <div>
            <h2 className="text-ink text-base font-semibold">Connection &amp; Sign-In</h2>
            <p className="text-ink-muted text-xs">
              Connect to your edge control plane or explore in zero-config Demo Mode.
            </p>
          </div>
        </div>

        <form
          onSubmit={handleSaveSettings}
          className="surface-panel space-y-4 rounded-2xl border p-5"
        >
          <div className="surface-muted flex items-center justify-between rounded-xl border px-3.5 py-2.5">
            <div className="flex items-center gap-2 text-xs">
              <Radio className="text-ink-secondary h-4 w-4" />
              <span className="text-ink font-medium">{STREAM_LABEL[streamStatus]}</span>
            </div>
            <label className="text-ink-secondary flex cursor-pointer items-center gap-1.5 text-xs">
              <input
                type="checkbox"
                checked={draftConfig.demoMode}
                onChange={(e) =>
                  setDraftConfig((prev) => ({ ...prev, demoMode: e.target.checked }))
                }
                className="h-4 w-4"
              />
              Demo Mode
            </label>
          </div>

          {validationError && (
            <p role="alert" className="signal-failed rounded-lg border px-3 py-2 text-xs">
              {validationError}
            </p>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="settings-api-url"
                className="text-ink-secondary block text-xs font-medium"
              >
                Edge API URL
              </label>
              {!draftConfig.apiUrl.trim() && (
                <button
                  type="button"
                  onClick={() =>
                    setDraftConfig((prev) => ({
                      ...prev,
                      apiUrl: defaultApiUrl(),
                      demoMode: false,
                    }))
                  }
                  className="signal-running rounded border px-2 py-0.5 font-mono text-[11px] font-medium transition hover:opacity-90"
                >
                  Use {new URL(defaultApiUrl()).host}
                </button>
              )}
            </div>
            <div className="flex gap-2">
              <input
                id="settings-api-url"
                type="url"
                value={draftConfig.apiUrl}
                onChange={(e) =>
                  setDraftConfig((prev) => ({
                    ...prev,
                    apiUrl: e.target.value,
                    demoMode: e.target.value.trim() === '' ? true : false,
                  }))
                }
                placeholder="https://api.snxwboard.app"
                className="field-input flex-1 rounded-lg border px-3 py-2 font-mono text-xs"
              />
              <button
                type="button"
                onClick={() => void handleCheckHealth()}
                className="surface-muted text-ink-secondary inline-flex items-center gap-1 rounded-lg border px-2.5 py-2 text-xs font-medium transition hover:opacity-90"
              >
                <Activity className="h-3.5 w-3.5" />
                Health
              </button>
            </div>
            {healthMessage && <p className="text-ink-muted text-[11px]">{healthMessage}</p>}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label
                htmlFor="settings-auth-mode"
                className="text-ink-secondary block text-xs font-medium"
              >
                Auth Mode
              </label>
              <select
                id="settings-auth-mode"
                value={draftConfig.authMode}
                onChange={(e) =>
                  setDraftConfig((prev) => ({
                    ...prev,
                    authMode: e.target.value as AuthMode,
                  }))
                }
                className="field-input w-full rounded-lg border px-2.5 py-2 text-xs"
              >
                <option value="bearer">Authorization: Bearer</option>
                <option value="cloudflare_access">Cloudflare Access Cookie</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="settings-owner-handle"
                className="text-ink-secondary block text-xs font-medium"
              >
                Identity Handle
              </label>
              <input
                id="settings-owner-handle"
                type="text"
                value={draftConfig.ownerHandle}
                onChange={(e) =>
                  setDraftConfig((prev) => ({ ...prev, ownerHandle: e.target.value }))
                }
                placeholder="@owner"
                className="field-input w-full rounded-lg border px-3 py-2 font-mono text-xs"
              />
            </div>
          </div>

          {draftConfig.authMode === 'bearer' && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="settings-bearer-token"
                  className="text-ink-secondary block text-xs font-medium"
                >
                  Bearer Token
                </label>
                {hasToken && (
                  <button
                    type="button"
                    onClick={onClearToken}
                    className="signal-failed inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium"
                  >
                    <Trash2 className="h-3 w-3" />
                    Clear token
                  </button>
                )}
              </div>
              <input
                id="settings-bearer-token"
                ref={tokenInputRef}
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  hasToken
                    ? 'Token active in session — paste to replace'
                    : 'Paste bearer token (sent in Authorization header only)'
                }
                className="field-input w-full rounded-lg border px-3 py-2 font-mono text-xs"
              />
              {hasToken && (
                <p className="signal-shipped inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium">
                  <KeyRound className="h-3 w-3" />
                  Bearer token active in this browser session (never stored in URLs or HTML).
                </p>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <label
              htmlFor="settings-daemon-url"
              className="text-ink-secondary block text-xs font-medium"
            >
              Local Daemon URL (optional)
            </label>
            <input
              id="settings-daemon-url"
              type="url"
              value={draftConfig.localDaemonUrl}
              onChange={(e) =>
                setDraftConfig((prev) => ({ ...prev, localDaemonUrl: e.target.value }))
              }
              placeholder="http://127.0.0.1:7766"
              className="field-input w-full rounded-lg border px-3 py-2 font-mono text-xs"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <button
              type="button"
              onClick={onResetDemo}
              className="surface-muted text-ink-secondary inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition hover:opacity-90"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset Demo
            </button>

            <button
              type="submit"
              className="btn-cruising inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold transition"
            >
              <Save className="h-3.5 w-3.5" />
              {savedNotice ? 'Saved' : 'Save & Connect'}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
