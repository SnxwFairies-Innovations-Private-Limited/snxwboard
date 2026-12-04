import { useState } from 'react';
import { CalendarClock, Cpu, GitBranch, Plus, Trash2 } from 'lucide-react';
import { KNOWN_COMMANDS, KNOWN_HANDLES } from '../lib/quickCapture';
import { SafeText } from './SafeText';
import type {
  AgentPresenceStatus,
  AppStreamStatus,
  CreateSchedulePayload,
  PresenceNode,
  Schedule,
} from '../lib/types';

export interface FleetAndSchedulesProps {
  presence: PresenceNode[];
  schedules: Schedule[];
  availableHandles: string[];
  onCreateSchedule: (payload: CreateSchedulePayload) => Promise<void>;
  onDeleteSchedule: (scheduleId: string) => Promise<void>;
  streamStatus?: AppStreamStatus;
}

function statusPill(status: AgentPresenceStatus): { dot: string; label: string; badge: string } {
  switch (status) {
    case 'running':
      return {
        dot: 'dot-running animate-pulse',
        label: 'Running',
        badge: 'signal-running',
      };
    case 'waiting':
      return {
        dot: 'dot-needs-you',
        label: 'Waiting',
        badge: 'signal-needs-you',
      };
    case 'online':
      return {
        dot: 'dot-shipped',
        label: 'Online',
        badge: 'signal-shipped',
      };
    default:
      return {
        dot: 'dot-failed',
        label: 'Offline',
        badge: 'signal-failed',
      };
  }
}

export function FleetAndSchedules({
  presence,
  schedules,
  availableHandles,
  onCreateSchedule,
  onDeleteSchedule,
  streamStatus,
}: FleetAndSchedulesProps) {
  const [name, setName] = useState('');
  const [cron, setCron] = useState('0 9 * * 1-5');
  const [toHandle, setToHandle] = useState('@builder-1');
  const [command, setCommand] = useState('/review');
  const [body, setBody] = useState('');
  const [saving, setSaving] = useState(false);

  const handleOptions = Array.from(
    new Set([...KNOWN_HANDLES, ...availableHandles]),
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cron.trim() || !body.trim() || !toHandle.trim()) return;
    setSaving(true);
    try {
      await onCreateSchedule({
        name: name.trim() || undefined,
        cron: cron.trim(),
        to_handle: toHandle.trim(),
        command: command || undefined,
        body: body.trim(),
      });
      setName('');
      setBody('');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label="Live Fleet and Schedules" className="space-y-8">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-ink text-lg font-semibold tracking-tight">Live Fleet</h1>
            <p className="text-ink-muted text-xs">
              Connected machines, active handles, and live branch leases. Records older than 90s
              are marked offline by the hub.
            </p>
          </div>
          <span className="text-ink-muted font-mono text-xs">
            {presence.filter((n) => n.status !== 'offline').length}/{presence.length} active
          </span>
        </div>

        {presence.length === 0 ? (
          <div className="surface-panel rounded-2xl border border-dashed p-8 text-center">
            <p className="text-ink-muted text-xs">
              {streamStatus === 'auth_required' || streamStatus === 'auth_error' || streamStatus === 'closed'
                ? 'Connect from Settings to load live fleet presence. Sample data is only shown in Demo Mode.'
                : 'No agents have published presence yet. Connected daemons report via POST /v1/presence.'}
            </p>
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {presence.map((node) => {
              const pill = statusPill(node.status);
              return (
                <div key={node.id} className="surface-panel rounded-2xl border p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-ink font-mono text-sm font-semibold">
                          {node.handle}
                        </span>
                        <span className="surface-muted text-ink-muted rounded border px-1.5 py-0.5 text-[10px] uppercase tracking-wide">
                          {node.role}
                        </span>
                        {node.stale && (
                          <span className="signal-failed rounded border px-1.5 py-0.5 text-[10px] font-medium">
                            stale
                          </span>
                        )}
                      </div>
                      <div className="text-ink-muted mt-1 flex items-center gap-1.5 text-xs">
                        <Cpu className="h-3.5 w-3.5" />
                        <span className="font-mono">{node.machine_name}</span>
                      </div>
                    </div>

                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${pill.badge}`}
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${pill.dot}`} />
                      {pill.label}
                    </span>
                  </div>

                  {(node.active_branch || node.active_repo || node.current_card_id) && (
                    <div className="surface-muted text-ink-secondary mt-3 rounded-xl border px-3 py-2 font-mono text-[11px]">
                      {node.active_repo && (
                        <div className="text-ink-muted truncate">{node.active_repo}</div>
                      )}
                      {node.active_branch && (
                        <div className="mt-0.5 flex items-center gap-1 truncate font-medium">
                          <GitBranch className="h-3 w-3 shrink-0" />
                          <span className="truncate">{node.active_branch}</span>
                        </div>
                      )}
                      {node.current_card_id && (
                        <div className="text-ink-muted mt-0.5 truncate">
                          card: {node.current_card_id}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <CalendarClock className="text-ink-muted h-5 w-5" />
          <div>
            <h2 className="text-ink text-base font-semibold">Cron-as-Message Schedules</h2>
            <p className="text-ink-muted text-xs">
              Five-field UTC cron expressions dispatched as unread messages to registered
              identities.
            </p>
          </div>
        </div>

        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="surface-panel grid gap-3 rounded-2xl border p-4 sm:grid-cols-2 lg:grid-cols-5"
        >
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Schedule name (optional)"
            className="field-input rounded-lg border px-3 py-2 text-xs sm:col-span-2"
          />
          <input
            type="text"
            required
            value={cron}
            onChange={(e) => setCron(e.target.value)}
            placeholder="0 9 * * 1-5"
            aria-label="UTC cron expression"
            className="field-input rounded-lg border px-3 py-2 font-mono text-xs"
          />
          <select
            aria-label="Target handle"
            value={toHandle}
            onChange={(e) => setToHandle(e.target.value)}
            className="field-input rounded-lg border px-2.5 py-2 font-mono text-xs"
          >
            {handleOptions.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
          <select
            aria-label="Slash command"
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            className="field-input rounded-lg border px-2.5 py-2 font-mono text-xs"
          >
            <option value="">No command</option>
            {KNOWN_COMMANDS.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <input
            type="text"
            required
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Message instructions sent on each cron tick..."
            className="field-input rounded-lg border px-3 py-2 text-xs sm:col-span-2 lg:col-span-4"
          />
          <button
            type="submit"
            disabled={saving}
            className="btn-cruising inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Schedule
          </button>
        </form>

        <div className="surface-panel overflow-hidden rounded-2xl border">
          <div className="divide-y divide-[var(--border-subtle)]">
            {schedules.map((sched) => (
              <div
                key={sched.id}
                className="flex flex-wrap items-center justify-between gap-3 px-5 py-4"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-ink text-sm font-semibold">
                      {sched.name || sched.id}
                    </span>
                    <code className="surface-muted text-ink-secondary rounded border px-1.5 py-0.5 font-mono text-[11px]">
                      {sched.cron}
                    </code>
                    <span className="signal-running rounded border px-1.5 py-0.5 font-mono text-[11px] font-medium">
                      {sched.to_handle}
                    </span>
                    {sched.command && (
                      <span className="surface-muted text-ink-secondary rounded border px-1.5 py-0.5 font-mono text-[11px]">
                        {sched.command}
                      </span>
                    )}
                    {sched.next_run_at && (
                      <span className="text-ink-muted font-mono text-[11px]">
                        next: {sched.next_run_at}
                      </span>
                    )}
                  </div>
                  <p className="text-ink-secondary text-xs">
                    <SafeText text={sched.body} />
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => void onDeleteSchedule(sched.id)}
                  aria-label={`Delete schedule ${sched.name || sched.id}`}
                  className="signal-failed inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition hover:opacity-90"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete
                </button>
              </div>
            ))}
            {schedules.length === 0 && (
              <p className="text-ink-muted p-6 text-center text-xs">
                {streamStatus === 'auth_required' || streamStatus === 'auth_error' || streamStatus === 'closed'
                  ? 'Connect from Settings to load live schedules. Sample data is only shown in Demo Mode.'
                  : 'No recurring schedules configured yet.'}
              </p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
