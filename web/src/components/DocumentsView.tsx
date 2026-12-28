import { useEffect, useMemo, useState } from 'react';
import {
  Bot,
  Check,
  Clock,
  Copy,
  Download,
  Edit3,
  FileText,
  FolderOpen,
  Maximize2,
  Minimize2,
  Pin,
  Plus,
  Save,
  Search,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AppStreamStatus,
  CreateNotePayload,
  Note,
  Project,
  UpdateNotePayload,
} from '../lib/types';
import { isStreamDisconnected } from '../lib/api';
import { looksLikeCsv } from '../lib/markdown';
import { MarkdownView } from './MarkdownView';
import { SafeText } from './SafeText';

export interface DocumentsViewProps {
  notes: Note[];
  projects: Project[];
  streamStatus?: AppStreamStatus;
  onCreateNote: (payload: CreateNotePayload) => Promise<void>;
  onUpdateNote: (id: string, payload: UpdateNotePayload) => Promise<void>;
  onDeleteNote: (id: string) => Promise<void>;
}

type LibraryFilter = 'all' | 'pinned' | 'agent';

interface Draft {
  id: string | null;
  title: string;
  slug: string;
  category: string;
  tags: string;
  body: string;
  pinned: boolean;
  sourceAgent: string;
}

const EMPTY_DRAFT: Draft = {
  id: null,
  title: '',
  slug: '',
  category: 'general',
  tags: '',
  body: '',
  pinned: false,
  sourceAgent: 'owner',
};

function categoryOf(note: Note): string {
  return note.category?.trim() || 'general';
}

function formatUpdated(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function downloadText(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function DocumentsView({
  notes,
  projects,
  streamStatus,
  onCreateNote,
  onUpdateNote,
  onDeleteNote,
}: DocumentsViewProps) {
  const [filter, setFilter] = useState<LibraryFilter>('all');
  const [category, setCategory] = useState<string>('all');
  const [tag, setTag] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const first = [...notes].sort(
      (a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at.localeCompare(a.updated_at),
    )[0];
    return first?.id ?? null;
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  const sorted = useMemo(
    () =>
      [...notes].sort(
        (a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at.localeCompare(a.updated_at),
      ),
    [notes],
  );

  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of sorted) {
      const key = categoryOf(note);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [sorted]);

  const tags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const note of sorted) {
      for (const item of note.tags_list ?? []) {
        counts.set(item, (counts.get(item) ?? 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 14);
  }, [sorted]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sorted.filter((note) => {
      if (filter === 'pinned' && !note.pinned) return false;
      if (filter === 'agent' && !note.source_agent) return false;
      if (category !== 'all' && categoryOf(note) !== category) return false;
      if (tag && !(note.tags_list ?? []).includes(tag)) return false;
      if (!q) return true;
      return (
        note.title.toLowerCase().includes(q) ||
        note.body.toLowerCase().includes(q) ||
        (note.tags_list ?? []).some((item) => item.toLowerCase().includes(q)) ||
        categoryOf(note).toLowerCase().includes(q) ||
        (note.source_agent ?? '').toLowerCase().includes(q)
      );
    });
  }, [sorted, filter, category, tag, query, ]);

  useEffect(() => {
    if (selectedId && filtered.some((note) => note.id === selectedId)) return;
    setSelectedId(filtered[0]?.id ?? null);
  }, [filtered, selectedId]);

  const selected = useMemo(
    () => notes.find((note) => note.id === selectedId) ?? null,
    [notes, selectedId],
  );

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  const startNew = () => {
    setDraft({ ...EMPTY_DRAFT, category: category === 'all' ? 'general' : category });
    setFullscreen(false);
  };

  const startEdit = (note: Note) => {
    setDraft({
      id: note.id,
      title: note.title,
      slug: note.slug ?? '',
      category: categoryOf(note),
      tags: (note.tags_list ?? []).join(', '),
      body: note.body,
      pinned: note.pinned,
      sourceAgent: note.source_agent ?? note.created_by ?? 'owner',
    });
    setFullscreen(false);
  };

  const saveDraft = async () => {
    if (!draft || saving) return;
    const title = draft.title.trim();
    if (!title) return;
    const tagsList = draft.tags
      .split(',')
      .map((item) => item.trim().replace(/^#/, ''))
      .filter(Boolean);
    const slug = draft.slug.trim() || null;
    const payload: CreateNotePayload = {
      title,
      body: draft.body,
      tags: tagsList,
      pinned: draft.pinned,
      category: draft.category.trim() || 'general',
      slug,
      source_agent: draft.sourceAgent.trim() || 'owner',
    };
    setSaving(true);
    try {
      if (draft.id) {
        await onUpdateNote(draft.id, payload as UpdateNotePayload);
        setSelectedId(draft.id);
      } else {
        await onCreateNote(payload);
      }
      setDraft(null);
    } finally {
      setSaving(false);
    }
  };

  const copyDocument = async (note: Note) => {
    try {
      await navigator.clipboard.writeText(note.body);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const reader = selected ? (
    <article className="flex min-h-0 flex-1 flex-col">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4 sm:px-7">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="signal-running rounded-full border px-2.5 py-0.5 font-mono text-[10px] uppercase tracking-wider">
              {categoryOf(selected)}
            </span>
            {selected.pinned && (
              <span className="signal-needs-you inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium">
                <Pin className="h-3 w-3" /> Pinned
              </span>
            )}
            {selected.source_agent && (
              <span className="surface-muted text-ink-secondary inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px]">
                <Bot className="h-3 w-3" /> {selected.source_agent}
              </span>
            )}
          </div>
          <h2 className="text-ink text-2xl font-semibold tracking-tight break-words sm:text-[28px]">
            <SafeText text={selected.title} />
          </h2>
          <p className="text-ink-muted flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px]">
            {selected.slug && <span>/{selected.slug}</span>}
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3 w-3" /> {formatUpdated(selected.updated_at)}
            </span>
            {selected.created_by && <span>{selected.created_by}</span>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setFullscreen((value) => !value)}
            aria-label={fullscreen ? 'Exit full-screen reader' : 'Open full-screen reader'}
            className="surface-muted text-ink-secondary inline-flex h-8 w-8 items-center justify-center rounded-xl border transition hover:opacity-90"
          >
            {fullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
          </button>
          <button
            type="button"
            onClick={() => void copyDocument(selected)}
            className="surface-muted text-ink-secondary inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition hover:opacity-90"
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
          {looksLikeCsv(selected.body) && (
            <button
              type="button"
              onClick={() => downloadText(`${selected.slug || 'document'}.csv`, selected.body, 'text/csv;charset=utf-8')}
              className="surface-muted text-ink-secondary inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition hover:opacity-90"
            >
              <Download className="h-3.5 w-3.5" /> CSV
            </button>
          )}
          <button
            type="button"
            onClick={() => void onUpdateNote(selected.id, { pinned: !selected.pinned })}
            aria-label={selected.pinned ? 'Unpin document' : 'Pin document'}
            className={`inline-flex h-8 w-8 items-center justify-center rounded-xl border transition hover:opacity-90 ${
              selected.pinned ? 'signal-needs-you' : 'surface-muted text-ink-secondary'
            }`}
          >
            <Pin className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => startEdit(selected)}
            className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold"
          >
            <Edit3 className="h-3.5 w-3.5" /> Edit
          </button>
          <button
            type="button"
            onClick={() => void onDeleteNote(selected.id)}
            aria-label={`Delete ${selected.title}`}
            className="surface-muted text-ink-muted inline-flex h-8 w-8 items-center justify-center rounded-xl border transition hover:text-[#B91C1C]"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 sm:px-7">
        {(selected.tags_list ?? []).length > 0 && (
          <div className="mb-5 flex flex-wrap gap-1.5">
            {selected.tags_list.map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => setTag(item)}
                className="surface-muted text-ink-secondary hover:border-[var(--link-fg)] rounded-full border px-2.5 py-0.5 font-mono text-[11px] transition"
              >
                #{item}
              </button>
            ))}
          </div>
        )}
        <MarkdownView markdown={selected.body} />
      </div>
    </article>
  ) : (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-16 text-center">
      <FileText className="text-ink-muted h-10 w-10" />
      <p className="text-ink text-base font-semibold">No document selected</p>
      <p className="text-ink-muted max-w-sm text-sm leading-relaxed">
        {sorted.length === 0
          ? isStreamDisconnected(streamStatus)
            ? 'Sign in to load your shared document library.'
            : 'Agents will save their notes, research and memory here with save_document. Create the first page.'
          : 'Pick a document from the library or start a new page.'}
      </p>
      <button
        type="button"
        onClick={startNew}
        className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
      >
        <Plus className="h-3.5 w-3.5" /> New document
      </button>
    </div>
  );

  const editor = draft ? (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5 sm:px-7">
        <div>
          <h2 className="text-ink text-base font-semibold">
            {draft.id ? 'Edit document' : 'New document'}
          </h2>
          <p className="text-ink-muted text-xs">
            Stored in snxwboard&apos;s unstructured document layer — no .md files needed.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setDraft(null)}
            className="surface-muted text-ink-secondary inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium"
          >
            <X className="h-3.5 w-3.5" /> Cancel
          </button>
          <button
            type="button"
            disabled={saving || !draft.title.trim()}
            onClick={() => void saveDraft()}
            className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold disabled:opacity-50"
          >
            {saving ? <Save className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
            {saving ? 'Saving…' : 'Save document'}
          </button>
        </div>
      </header>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-5 sm:px-7">
        <div className="grid gap-3 sm:grid-cols-2">
          <input
            type="text"
            value={draft.title}
            onChange={(event) => setDraft((prev) => (prev ? { ...prev, title: event.target.value } : prev))}
            placeholder="Document title"
            aria-label="Document title"
            className="field-input rounded-xl border px-3.5 py-2.5 text-base font-medium sm:col-span-2"
          />
          <input
            type="text"
            value={draft.slug}
            onChange={(event) => setDraft((prev) => (prev ? { ...prev, slug: event.target.value } : prev))}
            placeholder="slug (optional, upserts same document)"
            aria-label="Document slug"
            className="field-input rounded-xl border px-3.5 py-2 font-mono text-xs"
          />
          <input
            type="text"
            value={draft.category}
            onChange={(event) => setDraft((prev) => (prev ? { ...prev, category: event.target.value } : prev))}
            placeholder="Folder / category"
            aria-label="Document category"
            list="document-categories"
            className="field-input rounded-xl border px-3.5 py-2 text-xs"
          />
          <datalist id="document-categories">
            {categories.map(([name]) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          <input
            type="text"
            value={draft.tags}
            onChange={(event) => setDraft((prev) => (prev ? { ...prev, tags: event.target.value } : prev))}
            placeholder="tags, comma-separated"
            aria-label="Document tags"
            className="field-input rounded-xl border px-3.5 py-2 text-xs"
          />
          <input
            type="text"
            value={draft.sourceAgent}
            onChange={(event) => setDraft((prev) => (prev ? { ...prev, sourceAgent: event.target.value } : prev))}
            placeholder="Source agent (claude, codex, owner…)"
            aria-label="Source agent"
            className="field-input rounded-xl border px-3.5 py-2 font-mono text-xs"
          />
          <label className="text-ink-secondary flex items-center gap-2 text-xs sm:col-span-2">
            <input
              type="checkbox"
              checked={draft.pinned}
              onChange={(event) => setDraft((prev) => (prev ? { ...prev, pinned: event.target.checked } : prev))}
            />
            Pin this document to the top of the library
          </label>
        </div>
        <textarea
          value={draft.body}
          onChange={(event) => setDraft((prev) => (prev ? { ...prev, body: event.target.value } : prev))}
          placeholder={'Write markdown, notes, research or CSV blocks…\n\n# Heading\n\n- point one\n- point two'}
          aria-label="Document body"
          rows={20}
          className="field-input min-h-[360px] w-full resize-y rounded-2xl border p-4 font-mono text-[13px] leading-relaxed"
        />
      </div>
    </div>
  ) : null;

  const workspace = (
    <section aria-label="Documents and Knowledge" className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-ink flex items-center gap-2 text-2xl font-semibold tracking-tight">
            <FileText className="h-6 w-6" />
            Documents &amp; Knowledge
          </h1>
          <p className="text-ink-muted mt-1 max-w-2xl text-sm leading-relaxed">
            One shared, unstructured memory layer for every agent — Claude, Codex, Gemini, OpenCode and Hermes save
            directly here over MCP instead of scattering .md files.
          </p>
        </div>
        <button
          type="button"
          onClick={startNew}
          className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
        >
          <Plus className="h-3.5 w-3.5" /> New document
        </button>
      </div>

      <div className="surface-panel grid min-h-[640px] overflow-hidden rounded-3xl border lg:grid-cols-[250px_300px_minmax(0,1fr)]">
        <aside className="border-b border-[var(--border-subtle)] p-4 lg:border-r lg:border-b-0">
          <label className="surface-muted flex items-center gap-2 rounded-xl border px-3 py-2">
            <Search className="text-ink-muted h-3.5 w-3.5 shrink-0" />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search documents…"
              aria-label="Search documents"
              className="text-ink w-full bg-transparent text-xs focus:outline-none"
            />
          </label>

          <nav aria-label="Document library filters" className="mt-4 space-y-1">
            {(
              [
                { id: 'all', label: 'All documents', icon: FileText, count: sorted.length },
                { id: 'pinned', label: 'Pinned', icon: Pin, count: sorted.filter((n) => n.pinned).length },
                { id: 'agent', label: 'Agent memory', icon: Bot, count: sorted.filter((n) => n.source_agent).length },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setFilter(item.id);
                    setCategory('all');
                    setTag(null);
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs font-medium transition ${
                    filter === item.id && category === 'all'
                      ? 'btn-secondary'
                      : 'text-ink-secondary hover:bg-[var(--bg-surface-muted)]'
                  }`}
                >
                  <span className="inline-flex items-center gap-2">
                    <Icon className="h-3.5 w-3.5" /> {item.label}
                  </span>
                  <span className="font-mono text-[10px] tabular-nums opacity-75">{item.count}</span>
                </button>
              );
            })}
          </nav>

          <div className="mt-5">
            <p className="text-ink-muted mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider">
              <FolderOpen className="h-3 w-3" /> Folders
            </p>
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => setCategory('all')}
                className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs ${
                  category === 'all' ? 'surface-muted text-ink font-semibold' : 'text-ink-secondary'
                }`}
              >
                <span>All folders</span>
                <span className="font-mono text-[10px] opacity-75">{sorted.length}</span>
              </button>
              {categories.map(([name, count]) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => {
                    setCategory(name);
                    setFilter('all');
                  }}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs ${
                    category === name ? 'surface-muted text-ink font-semibold' : 'text-ink-secondary'
                  }`}
                >
                  <span className="truncate">{name}</span>
                  <span className="font-mono text-[10px] opacity-75">{count}</span>
                </button>
              ))}
            </div>
          </div>

          {tags.length > 0 && (
            <div className="mt-5">
              <p className="text-ink-muted mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider">
                <Tag className="h-3 w-3" /> Tags
              </p>
              <div className="flex flex-wrap gap-1.5">
                {tags.map(([name, count]) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => setTag((prev) => (prev === name ? null : name))}
                    className={`rounded-full border px-2 py-0.5 font-mono text-[10px] transition ${
                      tag === name ? 'signal-running' : 'surface-muted text-ink-secondary hover:opacity-80'
                    }`}
                  >
                    #{name} <span className="opacity-70">{count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </aside>

        <div className="flex min-h-0 flex-col border-b border-[var(--border-subtle)] lg:border-r lg:border-b-0">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
            <p className="text-ink-muted text-[11px] font-semibold uppercase tracking-wider">
              Library · {filtered.length}
            </p>
            {(category !== 'all' || tag || filter !== 'all' || query) && (
              <button
                type="button"
                onClick={() => {
                  setFilter('all');
                  setCategory('all');
                  setTag(null);
                  setQuery('');
                }}
                className="text-ink-muted hover:text-ink text-[11px] underline"
              >
                Clear
              </button>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {filtered.length === 0 ? (
              <div className="text-ink-muted px-3 py-10 text-center text-xs leading-relaxed">
                {sorted.length === 0
                  ? 'No documents yet. Agents can call save_document over MCP, or create one here.'
                  : 'No documents match these filters.'}
              </div>
            ) : (
              <div className="space-y-1">
                {filtered.map((note) => {
                  const active = note.id === selectedId;
                  return (
                    <button
                      key={note.id}
                      type="button"
                      onClick={() => {
                        setSelectedId(note.id);
                        setDraft(null);
                      }}
                      className={`block w-full rounded-2xl px-3 py-3 text-left transition ${
                        active ? 'surface-muted ring-1 ring-[var(--link-fg)]/30' : 'hover:bg-[var(--bg-surface-muted)]'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="text-ink line-clamp-2 text-sm font-semibold leading-snug">
                          <SafeText text={note.title} />
                        </span>
                        {note.pinned && <Pin className="signal-needs-you mt-0.5 h-3 w-3 shrink-0" />}
                      </div>
                      <p className="text-ink-muted mt-1 line-clamp-2 text-[11px] leading-relaxed">
                        {note.body.replace(/[#*`>|-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140) || 'Empty document'}
                      </p>
                      <div className="text-ink-muted mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[10px]">
                        <span className="signal-running rounded-full border px-1.5 py-0.5">
                          {categoryOf(note)}
                        </span>
                        {note.source_agent && <span>{note.source_agent}</span>}
                        <span>{formatUpdated(note.updated_at)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="flex min-h-0 flex-col">{draft ? editor : reader}</div>
      </div>

      {projects.length > 0 && (
        <p className="text-ink-muted text-[11px]">
          Documents can be filtered by project via <code className="font-mono">/v1/documents?project_id=…</code> and
          saved by any agent through the MCP tools <code className="font-mono">save_document</code>,{' '}
          <code className="font-mono">search_documents</code> and <code className="font-mono">list_documents</code>.
        </p>
      )}
    </section>
  );

  if (fullscreen && selected && !draft) {
    return (
      <div className="altitude-canvas fixed inset-0 z-50 flex flex-col">
        {reader}
      </div>
    );
  }

  return workspace;
}
