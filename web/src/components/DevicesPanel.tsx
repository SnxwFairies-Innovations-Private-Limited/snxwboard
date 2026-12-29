import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, Copy, Laptop, RefreshCw, ShieldOff } from 'lucide-react';
import { ApiError, SnxwBoardClient } from '../lib/api';
import { copyTextToClipboard } from '../lib/clipboard';
import { HOSTED_MCP_URL } from '../lib/links';
import { sanitizeApiBaseUrl } from '../lib/security';
import { defaultApiUrl, resolveApiTransportUrl } from '../lib/snxwbox';
import type { AuthMode, DeviceRecord } from '../lib/types';

export interface DevicesPanelProps {
  client?: SnxwBoardClient;
  apiUrl?: string;
  authMode?: AuthMode;
  onDevicesChange?: (devices: DeviceRecord[]) => void;
}

function formatLastSeen(value: string | null): string {
  if (!value) return 'Never seen';
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  const diffMs = Date.now() - parsed;
  if (diffMs < 60_000) return 'Just now';
  if (diffMs < 3_600_000) return `${Math.round(diffMs / 60_000)}m ago`;
  if (diffMs < 86_400_000) return `${Math.round(diffMs / 3_600_000)}h ago`;
  return new Date(parsed).toISOString().slice(0, 16).replace('T', ' ');
}

export function DevicesPanel({
  client,
  apiUrl,
  authMode,
  onDevicesChange,
}: DevicesPanelProps) {
  const resolvedClient = useMemo(() => {
    if (client) return client;
    const base = sanitizeApiBaseUrl(apiUrl || '') || defaultApiUrl();
    return new SnxwBoardClient({ baseUrl: resolveApiTransportUrl(base), authMode: authMode ?? 'bearer' });
  }, [apiUrl, authMode, client]);

  const [devices, setDevices] = useState<DeviceRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<{ key: string; ok: boolean } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const nextDevices = await resolvedClient.getDevices();
      setDevices(nextDevices);
      onDevicesChange?.(nextDevices);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setError('Sign in to manage connected devices.');
      } else {
        setError('Could not load connected devices.');
      }
      setDevices([]);
    } finally {
      setLoading(false);
    }
  }, [resolvedClient, onDevicesChange]);

  useEffect(() => {
    void load();
  }, [load]);

  const copyText = async (text: string, key: string) => {
    const ok = await copyTextToClipboard(text);
    setCopyState({ key, ok });
    setTimeout(
      () => setCopyState((current) => (current?.key === key ? null : current)),
      2400,
    );
  };

  const renderCopyLabel = (key: string) => {
    if (copyState?.key !== key) return 'Copy';
    return copyState.ok ? 'Copied' : 'Copy failed — select text manually';
  };

  const renderCopyIcon = (key: string) => {
    if (copyState?.key !== key) return <Copy className="h-3.5 w-3.5" />;
    return copyState.ok ? (
      <Check className="h-3.5 w-3.5" />
    ) : (
      <AlertTriangle className="h-3.5 w-3.5" />
    );
  };

  const handleRevoke = async (device: DeviceRecord) => {
    setBusyId(device.id);
    setError(null);
    try {
      await resolvedClient.revokeDevice(device.id);
      const nextDevices = devices.filter((item) => item.id !== device.id);
      setDevices(nextDevices);
      onDevicesChange?.(nextDevices);
    } catch (err) {
      setError(err instanceof ApiError ? 'Could not revoke this device.' : 'Could not revoke this device.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section aria-label="Connected Devices" className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <Laptop className="text-ink-muted mt-0.5 h-5 w-5" />
          <div>
            <h2 className="text-ink text-base font-semibold">Connected Devices</h2>
            <p className="text-ink-muted text-xs">
              One command connects any laptop, workstation, or Cloud VM without copying secrets.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          aria-label="Refresh connected devices"
          className="surface-muted text-ink-secondary inline-flex items-center gap-1 rounded-lg border px-2 py-1.5 text-xs font-medium"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </button>
      </div>

      <div className="surface-panel space-y-3 rounded-2xl border p-5">
        <div>
          <p className="text-ink-secondary text-xs font-medium">Connect a new machine</p>
          <div className="surface-muted mt-1.5 flex items-center justify-between gap-2 rounded-lg border px-3 py-2">
            <code className="text-ink font-mono text-xs">snxw login</code>
            <button
              type="button"
              onClick={() => void copyText('snxw login', 'login')}
              aria-label="Copy snxw login command"
              className="text-ink-secondary inline-flex items-center gap-1 text-[11px] font-medium"
            >
              {renderCopyIcon('login')}
              {renderCopyLabel('login')}
            </button>
          </div>
        </div>
        <div>
          <p className="text-ink-secondary text-xs font-medium">Hosted MCP URL</p>
          <div className="surface-muted mt-1.5 flex items-center justify-between gap-2 rounded-lg border px-3 py-2">
            <code className="text-ink font-mono text-xs">{HOSTED_MCP_URL}</code>
            <button
              type="button"
              onClick={() => void copyText(HOSTED_MCP_URL, 'mcp')}
              aria-label="Copy hosted MCP URL"
              className="text-ink-secondary inline-flex items-center gap-1 text-[11px] font-medium"
            >
              {renderCopyIcon('mcp')}
              {renderCopyLabel('mcp')}
            </button>
          </div>
        </div>
      </div>

      {error && (
        <p role="alert" className="signal-failed rounded-lg border px-3 py-2 text-xs">
          {error}
        </p>
      )}

      {loading ? (
        <p role="status" className="text-ink-muted text-xs">
          Loading connected devices…
        </p>
      ) : devices.length === 0 ? (
        <div className="surface-panel rounded-2xl border border-dashed p-5 text-center">
          <p className="text-ink-muted text-xs">No devices connected yet. Run snxw login on any machine.</p>
        </div>
      ) : (
        <ul className="space-y-2.5">
          {devices.map((device) => (
            <li key={device.id} className="surface-panel rounded-2xl border p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span
                      aria-label={device.online ? 'Online' : 'Offline'}
                      title={device.online ? 'Online' : 'Offline'}
                      className={`h-2 w-2 rounded-full ${
                        device.online ? 'dot-running' : 'bg-ink-muted/50'
                      }`}
                    />
                    <p className="text-ink truncate text-sm font-semibold">{device.device_name}</p>
                  </div>
                  <p className="text-ink-muted mt-1 font-mono text-[11px]">
                    {device.handle} · {device.os || 'unknown os'}
                    {device.arch ? ` / ${device.arch}` : ''}
                  </p>
                  <p className="text-ink-muted mt-1 text-[11px]">
                    Machine {device.machine_id} · Last seen {formatLastSeen(device.presence_updated_at ?? device.last_seen_at)}
                  </p>
                  {device.connected_agents.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {device.connected_agents.map((agent) => (
                        <span
                          key={agent}
                          className="signal-running rounded-full border px-2 py-0.5 font-mono text-[11px]"
                        >
                          {agent}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  disabled={busyId === device.id}
                  onClick={() => void handleRevoke(device)}
                  className="signal-failed inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium disabled:opacity-50"
                >
                  <ShieldOff className="h-3.5 w-3.5" />
                  {busyId === device.id ? 'Revoking…' : 'Revoke'}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
