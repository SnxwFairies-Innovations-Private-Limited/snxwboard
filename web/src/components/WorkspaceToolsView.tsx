import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  Download,
  FileText,
  Layers,
  Link2,
  Pin,
  Play,
  Plus,
  Rocket,
  Search,
  Square,
  Trash2,
} from 'lucide-react';
import { SafeText } from './SafeText';
import type {
  Card,
  CardPriority,
  CardTemplate,
  ClipNotePayload,
  CreateCardPayload,
  CreateNotePayload,
  CreateTemplatePayload,
  CreateWorkLogPayload,
  Note,
  Project,
  StandupSummary,
  UpdateNotePayload,
  WorkLog,
} from '../lib/types';

export interface WorkspaceToolsViewProps {
  standup: StandupSummary | null;
  notes: Note[];
  templates: CardTemplate[];
  workLogs: WorkLog[];
  totalWorkSeconds: number;
  cards: Card[];
  projects: Project[];
  onRefreshStandup?: (windowHours: number) => Promise<void>;
  onCreateNote: (payload: CreateNotePayload) => Promise<void>;
  onUpdateNote: (id: string, payload: UpdateNotePayload) => Promise<void>;
  onDeleteNote: (id: string) => Promise<void>;
  onCreateTemplate: (payload: CreateTemplatePayload) => Promise<void>;
  onDeleteTemplate: (id: string) => Promise<void>;
  onSpawnCard: (payload: CreateCardPayload) => Promise<void>;
  onCreateWorkLog: (payload: CreateWorkLogPayload) => Promise<void>;
  onDeleteWorkLog: (id: string) => Promise<void>;
  onClipNote?: (payload: ClipNotePayload) => Promise<boolean>;
}

type SubView = 'standup' | 'notes' | 'templates' | 'focus';

function formatDuration(sec: number): string {
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function escapeCsvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

function triggerDownload(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function WorkspaceToolsView({
  standup,
  notes,
  templates,
  workLogs,
  totalWorkSeconds,
  cards,
  projects,
  onRefreshStandup,
  onCreateNote,
  onUpdateNote,
  onDeleteNote,
  onCreateTemplate,
  onDeleteTemplate,
  onSpawnCard,
  onCreateWorkLog,
  onDeleteWorkLog,
  onClipNote,
}: WorkspaceToolsViewProps) {
  const [subView, setSubView] = useState<SubView>('standup');
  const [copied, setCopied] = useState(false);

  const [noteSearch, setNoteSearch] = useState('');
  const [noteTitle, setNoteTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [noteTags, setNoteTags] = useState('');
  const [notePinned, setNotePinned] = useState(false);
  const [noteProjectId, setNoteProjectId] = useState('');

  const [clipUrl, setClipUrl] = useState('');
  const [clipTags, setClipTags] = useState('');
  const [clipping, setClipping] = useState(false);

  const [tplName, setTplName] = useState('');
  const [tplDesc, setTplDesc] = useState('');
  const [tplPriority, setTplPriority] = useState<CardPriority>('medium');
  const [tplLabels, setTplLabels] = useState('');
  const [tplChecklist, setTplChecklist] = useState('');

  const [timerStartedAt, setTimerStartedAt] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [focusCardId, setFocusCardId] = useState('');
  const [focusProjectId, setFocusProjectId] = useState('');
  const [focusNote, setFocusNote] = useState('');
  const [manualMinutes, setManualMinutes] = useState('30');

  useEffect(() => {
    if (timerStartedAt === null) return;
    const handle = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - timerStartedAt) / 1000)));
    }, 1000);
    return () => clearInterval(handle);
  }, [timerStartedAt]);

  const filteredNotes = useMemo(() => {
    const q = noteSearch.trim().toLowerCase();
    return [...notes]
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at.localeCompare(a.updated_at))
      .filter((n) => {
        if (!q) return true;
        return (
          n.title.toLowerCase().includes(q) ||
          n.body.toLowerCase().includes(q) ||
          n.tags_list.some((t) => t.toLowerCase().includes(q))
        );
      });
  }, [noteSearch, notes]);

  const handleCopyMarkdown = async () => {
    if (!standup?.markdown) return;
    try {
      await navigator.clipboard.writeText(standup.markdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteTitle.trim()) return;
    await onCreateNote({
      title: noteTitle.trim(),
      body: noteBody,
      tags: noteTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
      pinned: notePinned,
      project_id: noteProjectId || null,
    });
    setNoteTitle('');
    setNoteBody('');
    setNoteTags('');
    setNotePinned(false);
  };

  const handleClip = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onClipNote || clipping || !clipUrl.trim()) return;
    setClipping(true);
    try {
      const saved = await onClipNote({
        url: clipUrl.trim(),
        tags: clipTags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        project_id: noteProjectId || null,
      });
      if (saved) {
        setClipUrl('');
        setClipTags('');
      }
    } finally {
      setClipping(false);
    }
  };

  const handleAddTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tplName.trim()) return;
    await onCreateTemplate({
      name: tplName.trim(),
      description: tplDesc.trim(),
      default_status: 'ready',
      default_priority: tplPriority,
      default_labels: tplLabels
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
      checklist: tplChecklist
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
    });
    setTplName('');
    setTplDesc('');
    setTplLabels('');
    setTplChecklist('');
  };

  const handleStopTimer = async () => {
    if (timerStartedAt === null) return;
    const dur = Math.max(1, Math.floor((Date.now() - timerStartedAt) / 1000));
    const startedIso = new Date(timerStartedAt).toISOString();
    setTimerStartedAt(null);
    setElapsedSec(0);
    await onCreateWorkLog({
      card_id: focusCardId || null,
      project_id: focusProjectId || null,
      started_at: startedIso,
      ended_at: new Date().toISOString(),
      duration_sec: dur,
      note: focusNote.trim() || undefined,
    });
    setFocusNote('');
  };

  const handleManualLog = async (e: React.FormEvent) => {
    e.preventDefault();
    const mins = Math.max(1, Number(manualMinutes) || 0);
    await onCreateWorkLog({
      card_id: focusCardId || null,
      project_id: focusProjectId || null,
      duration_sec: Math.round(mins * 60),
      note: focusNote.trim() || undefined,
    });
    setFocusNote('');
  };

  const exportJson = () => {
    triggerDownload(
      'snxwboard-work-logs.json',
      JSON.stringify({ total_seconds: totalWorkSeconds, work_logs: workLogs }, null, 2),
      'application/json',
    );
  };

  const exportCsv = () => {
    const header = ['id', 'actor', 'card_id', 'project_id', 'duration_sec', 'started_at', 'note'].join(',');
    const rows = workLogs.map((log) =>
      [
        log.id,
        log.actor,
        log.card_id ?? '',
        log.project_id ?? '',
        String(log.duration_sec),
        log.started_at,
        log.note ?? '',
      ]
        .map(escapeCsvCell)
        .join(','),
    );
    triggerDownload('snxwboard-work-logs.csv', [header, ...rows].join('\n'), 'text/csv;charset=utf-8');
  };

  return (
    <section aria-label="Workspace Tools" className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-ink flex items-center gap-2 text-lg font-semibold tracking-tight">
            <Layers className="h-5 w-5" />
            Workspace
          </h1>
          <p className="text-ink-muted text-xs">
            Daily standups, pinned runbooks, reusable card templates, and focus time tracking.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'standup', label: 'Daily Standup', icon: FileText },
              { id: 'notes', label: 'Notes & Runbooks', icon: Pin },
              { id: 'templates', label: 'Templates', icon: Layers },
              { id: 'focus', label: 'Focus & Time Logs', icon: Clock },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSubView(item.id)}
                className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                  subView === item.id
                    ? 'btn-secondary'
                    : 'surface-muted text-ink-secondary hover:opacity-90'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      {subView === 'standup' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {[24, 48, 168].map((hours) => (
                <button
                  key={hours}
                  type="button"
                  onClick={() => void onRefreshStandup?.(hours)}
                  className={`rounded-xl border px-3 py-1.5 font-mono text-xs ${
                    (standup?.window_hours ?? 24) === hours
                      ? 'btn-secondary'
                      : 'surface-muted text-ink-secondary'
                  }`}
                >
                  {hours}h
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => void handleCopyMarkdown()}
              className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold"
            >
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? 'Copied markdown' : 'Copy markdown'}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="surface-panel rounded-2xl border p-4">
              <p className="text-ink-muted text-[11px]">Shipped cards</p>
              <p className="text-ink mt-1 font-mono text-xl font-semibold tabular-nums">
                {standup?.shipped.length ?? 0}
              </p>
            </div>
            <div className="surface-panel rounded-2xl border p-4">
              <p className="text-ink-muted text-[11px]">Merged PRs</p>
              <p className="text-ink mt-1 font-mono text-xl font-semibold tabular-nums">
                {standup?.merges ?? 0}
              </p>
            </div>
            <div className="surface-panel rounded-2xl border p-4">
              <p className="text-ink-muted text-[11px]">Logged time</p>
              <p className="text-ink mt-1 font-mono text-xl font-semibold tabular-nums">
                {((standup?.logged_seconds ?? 0) / 3600).toFixed(1)}h
              </p>
            </div>
            <div className="surface-panel rounded-2xl border p-4">
              <p className="text-ink-muted text-[11px]">Incidents</p>
              <p className="text-ink mt-1 font-mono text-xl font-semibold tabular-nums">
                {standup?.incidents ?? 0}
              </p>
            </div>
          </div>

          <div className="surface-panel rounded-2xl border p-4">
            <pre className="text-ink-secondary overflow-x-auto whitespace-pre-wrap font-mono text-xs leading-relaxed">
              {standup?.markdown ?? 'No standup generated yet.'}
            </pre>
          </div>
        </div>
      )}

      {subView === 'notes' && (
        <div className="space-y-4">
          {onClipNote && (
            <form
              onSubmit={(e) => void handleClip(e)}
              aria-label="Clip URL to note"
              className="surface-panel space-y-2 rounded-2xl border p-4"
            >
              <h2 className="text-ink inline-flex items-center gap-1.5 text-xs font-semibold">
                <Link2 className="h-3.5 w-3.5" />
                Clip URL -&gt; Note
              </h2>
              <div className="flex flex-wrap gap-2">
                <input
                  type="url"
                  required
                  pattern="https://.*"
                  title="Enter an https:// address"
                  value={clipUrl}
                  onChange={(e) => setClipUrl(e.target.value)}
                  placeholder="https://example.com/article"
                  aria-label="Article URL"
                  className="surface-muted text-ink min-w-0 flex-1 basis-56 rounded-xl border px-3 py-2 text-xs"
                />
                <input
                  type="text"
                  value={clipTags}
                  onChange={(e) => setClipTags(e.target.value)}
                  placeholder="tags, comma-separated"
                  aria-label="Clip tags"
                  className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs"
                />
                <button
                  type="submit"
                  disabled={clipping}
                  className="btn-cruising rounded-xl px-3 py-2 text-xs font-semibold disabled:opacity-50"
                >
                  {clipping ? 'Clipping…' : 'Clip article'}
                </button>
              </div>
            </form>
          )}
          <form
            onSubmit={(e) => void handleAddNote(e)}
            className="surface-panel space-y-3 rounded-2xl border p-4"
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <input
                type="text"
                required
                value={noteTitle}
                onChange={(e) => setNoteTitle(e.target.value)}
                placeholder="Note or runbook title"
                aria-label="Note title"
                className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none sm:col-span-2"
              />
              <select
                value={noteProjectId}
                onChange={(e) => setNoteProjectId(e.target.value)}
                aria-label="Note project"
                className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none"
              >
                <option value="">No project</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <textarea
              rows={3}
              value={noteBody}
              onChange={(e) => setNoteBody(e.target.value)}
              placeholder="Write runbook steps, decision context, or release checklist..."
              aria-label="Note body"
              className="surface-muted text-ink w-full rounded-xl border px-3 py-2 text-xs focus:outline-none"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={noteTags}
                  onChange={(e) => setNoteTags(e.target.value)}
                  placeholder="tags, comma-separated"
                  aria-label="Note tags"
                  className="surface-muted text-ink rounded-xl border px-3 py-1.5 text-xs focus:outline-none"
                />
                <label className="text-ink-secondary inline-flex items-center gap-1.5 text-xs">
                  <input
                    type="checkbox"
                    checked={notePinned}
                    onChange={(e) => setNotePinned(e.target.checked)}
                  />
                  Pin
                </label>
              </div>
              <button
                type="submit"
                className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold"
              >
                <Plus className="h-3.5 w-3.5" />
                Save note
              </button>
            </div>
          </form>

          <label className="surface-panel flex items-center gap-2 rounded-2xl border px-3 py-2">
            <Search className="text-ink-muted h-3.5 w-3.5" />
            <input
              type="text"
              value={noteSearch}
              onChange={(e) => setNoteSearch(e.target.value)}
              placeholder="Search notes and tags..."
              className="text-ink w-full bg-transparent text-xs focus:outline-none"
            />
          </label>

          <div className="grid gap-3 md:grid-cols-2">
            {filteredNotes.map((note) => (
              <article key={note.id} className="surface-panel flex flex-col justify-between rounded-2xl border p-4">
                <div className="space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <h2 className="text-ink text-sm font-semibold">
                      <SafeText text={note.title} />
                    </h2>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        aria-label={note.pinned ? 'Unpin note' : 'Pin note'}
                        onClick={() => void onUpdateNote(note.id, { pinned: !note.pinned })}
                        className={`rounded-lg p-1 transition ${
                          note.pinned
                            ? 'signal-needs-you border'
                            : 'text-ink-muted hover:bg-[var(--bg-surface-muted)]'
                        }`}
                      >
                        <Pin className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete ${note.title}`}
                        onClick={() => void onDeleteNote(note.id)}
                        className="text-ink-muted rounded-lg p-1 hover:bg-[var(--bg-surface-muted)] hover:text-[#B91C1C]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  <p className="text-ink-secondary whitespace-pre-wrap text-xs">
                    <SafeText text={note.body} />
                  </p>
                </div>
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
                  <div className="flex flex-wrap gap-1">
                    {note.tags_list.map((tag) => (
                      <span
                        key={tag}
                        className="surface-muted text-ink-muted rounded-full border px-2 py-0.5 font-mono text-[10px]"
                      >
                        #{tag}
                      </span>
                    ))}
                  </div>
                  <span className="text-ink-muted font-mono text-[10px]">
                    {note.created_by}
                  </span>
                </div>
              </article>
            ))}
          </div>
        </div>
      )}

      {subView === 'templates' && (
        <div className="space-y-4">
          <form
            onSubmit={(e) => void handleAddTemplate(e)}
            className="surface-panel space-y-3 rounded-2xl border p-4"
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <input
                type="text"
                required
                value={tplName}
                onChange={(e) => setTplName(e.target.value)}
                placeholder="Template name"
                aria-label="Template name"
                className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none"
              />
              <select
                value={tplPriority}
                onChange={(e) => setTplPriority(e.target.value as CardPriority)}
                aria-label="Default priority"
                className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none"
              >
                <option value="urgent">urgent</option>
                <option value="high">high</option>
                <option value="medium">medium</option>
                <option value="low">low</option>
              </select>
              <input
                type="text"
                value={tplLabels}
                onChange={(e) => setTplLabels(e.target.value)}
                placeholder="labels, comma-separated"
                aria-label="Template labels"
                className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none"
              />
            </div>
            <input
              type="text"
              value={tplDesc}
              onChange={(e) => setTplDesc(e.target.value)}
              placeholder="Default card description"
              aria-label="Template description"
              className="surface-muted text-ink w-full rounded-xl border px-3 py-2 text-xs focus:outline-none"
            />
            <textarea
              rows={2}
              value={tplChecklist}
              onChange={(e) => setTplChecklist(e.target.value)}
              placeholder="Checklist items (one per line)"
              aria-label="Template checklist"
              className="surface-muted text-ink w-full rounded-xl border px-3 py-2 text-xs focus:outline-none"
            />
            <button
              type="submit"
              className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold"
            >
              <Plus className="h-3.5 w-3.5" />
              Save template
            </button>
          </form>

          <div className="grid gap-3 md:grid-cols-2">
            {templates.map((tpl) => (
              <article key={tpl.id} className="surface-panel flex flex-col justify-between rounded-2xl border p-4">
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <h2 className="text-ink text-sm font-semibold">
                      <SafeText text={tpl.name} />
                    </h2>
                    <span className="surface-muted text-ink-muted rounded-full border px-2 py-0.5 font-mono text-[10px]">
                      {tpl.default_priority}
                    </span>
                  </div>
                  {tpl.description && (
                    <p className="text-ink-secondary text-xs">
                      <SafeText text={tpl.description} />
                    </p>
                  )}
                  {tpl.checklist.length > 0 && (
                    <ul className="text-ink-muted list-inside list-disc space-y-0.5 text-xs">
                      {tpl.checklist.map((item, i) => (
                        <li key={i}>
                          <SafeText text={item} />
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <div className="mt-4 flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3">
                  <button
                    type="button"
                    onClick={() =>
                      void onSpawnCard({
                        title: tpl.name,
                        summary: [
                          tpl.description,
                          ...tpl.checklist.map((line) => `- [ ] ${line}`),
                        ]
                          .filter(Boolean)
                          .join('\n'),
                        status: tpl.default_status,
                        priority: tpl.default_priority,
                        labels: tpl.labels,
                      })
                    }
                    className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold"
                  >
                    <Rocket className="h-3.5 w-3.5" />
                    Spawn card
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete template ${tpl.name}`}
                    onClick={() => void onDeleteTemplate(tpl.id)}
                    className="text-ink-muted rounded-lg p-1.5 hover:bg-[var(--bg-surface-muted)] hover:text-[#B91C1C]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </article>
            ))}
          </div>
        </div>
      )}

      {subView === 'focus' && (
        <div className="space-y-4">
          <div className="surface-panel flex flex-wrap items-center justify-between gap-4 rounded-2xl border p-5">
            <div className="space-y-1">
              <p className="text-ink-muted text-[11px] uppercase tracking-wider">Focus Timer</p>
              <p className="text-ink font-mono text-3xl font-semibold tabular-nums">
                {formatDuration(elapsedSec)}
              </p>
              <p className="text-ink-muted text-xs tabular-nums">
                Total logged: {(totalWorkSeconds / 3600).toFixed(1)}h across {workLogs.length} entries
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {timerStartedAt === null ? (
                <button
                  type="button"
                  onClick={() => {
                    setTimerStartedAt(Date.now());
                    setElapsedSec(0);
                  }}
                  className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
                >
                  <Play className="h-3.5 w-3.5" />
                  Start timer
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleStopTimer()}
                  className="signal-failed inline-flex items-center gap-1.5 rounded-xl border px-4 py-2 text-xs font-semibold"
                >
                  <Square className="h-3.5 w-3.5" />
                  Stop & log
                </button>
              )}
              <button
                type="button"
                onClick={exportJson}
                className="surface-muted text-ink-secondary inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium"
              >
                <Download className="h-3.5 w-3.5" />
                JSON
              </button>
              <button
                type="button"
                onClick={exportCsv}
                className="surface-muted text-ink-secondary inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium"
              >
                <Download className="h-3.5 w-3.5" />
                CSV
              </button>
            </div>
          </div>

          <form
            onSubmit={(e) => void handleManualLog(e)}
            className="surface-panel grid gap-3 rounded-2xl border p-4 sm:grid-cols-2 lg:grid-cols-5"
          >
            <select
              value={focusCardId}
              onChange={(e) => setFocusCardId(e.target.value)}
              aria-label="Focus card"
              className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none"
            >
              <option value="">No linked card</option>
              {cards.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title.slice(0, 48)}
                </option>
              ))}
            </select>
            <select
              value={focusProjectId}
              onChange={(e) => setFocusProjectId(e.target.value)}
              aria-label="Focus project"
              className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none"
            >
              <option value="">No project</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={focusNote}
              onChange={(e) => setFocusNote(e.target.value)}
              placeholder="What did you work on?"
              aria-label="Work log note"
              className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none"
            />
            <input
              type="number"
              min="1"
              value={manualMinutes}
              onChange={(e) => setManualMinutes(e.target.value)}
              aria-label="Minutes"
              className="surface-muted text-ink rounded-xl border px-3 py-2 font-mono text-xs focus:outline-none"
            />
            <button
              type="submit"
              className="btn-secondary rounded-xl px-3 py-2 text-xs font-semibold"
            >
              Log minutes
            </button>
          </form>

          <div className="surface-panel divide-y divide-[var(--border-subtle)] rounded-2xl border">
            {workLogs.length === 0 ? (
              <p className="text-ink-muted p-6 text-center text-xs">No time logs recorded yet.</p>
            ) : (
              workLogs.map((log) => (
                <div key={log.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-ink font-medium">
                      <SafeText text={log.note || 'Focus session'} />
                    </p>
                    <p className="text-ink-muted font-mono text-[10px]">
                      {log.actor} · {log.started_at.slice(0, 16).replace('T', ' ')}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-ink font-mono font-semibold tabular-nums">
                      {formatDuration(log.duration_sec)}
                    </span>
                    <button
                      type="button"
                      aria-label={`Delete log ${log.id}`}
                      onClick={() => void onDeleteWorkLog(log.id)}
                      className="text-ink-muted rounded-lg p-1 hover:bg-[var(--bg-surface-muted)] hover:text-[#B91C1C]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </section>
  );
}
