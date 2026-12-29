import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Activity,
  BookOpen,
  Building2,
  Factory,
  FileText,
  FolderKanban,
  GitFork,
  Inbox,
  Kanban,
  Laptop,
  Layers,
  Moon,
  Radio,
  Search,
  Ship,
  Sun,
  Zap,
} from 'lucide-react';
import type {
  Card,
  Note,
  OpsEvent,
  PresenceNode,
  Project,
  Standard,
  SurfaceTab,
  ThemeMode,
} from '../lib/types';

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  cards: Card[];
  opsEvents?: OpsEvent[];
  projects?: Project[];
  notes?: Note[];
  standards: Standard[];
  presence: PresenceNode[];
  theme: ThemeMode;
  onNavigate: (tab: SurfaceTab) => void;
  onToggleTheme: () => void;
  onOpenQuickCapture: () => void;
}

type PaletteIcon =
  | 'inbox'
  | 'devices'
  | 'tasks'
  | 'ops'
  | 'factory'
  | 'ship'
  | 'board'
  | 'projects'
  | 'graph'
  | 'workspace'
  | 'fleet'
  | 'standards'
  | 'documents'
  | 'note'
  | 'capture'
  | 'theme';

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: PaletteIcon;
  run: () => void;
}

export function CommandPalette({
  open,
  onClose,
  cards,
  opsEvents = [],
  projects = [],
  notes = [],
  standards,
  presence,
  theme,
  onNavigate,
  onToggleTheme,
  onOpenQuickCapture,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIdx(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const go = (tab: SurfaceTab) => () => {
      onNavigate(tab);
      onClose();
    };

    const base: PaletteItem[] = [
      {
        id: 'act-capture',
        group: 'Actions',
        label: 'Quick Capture (@handle /command)',
        hint: 'Q',
        icon: 'capture',
        run: () => {
          onClose();
          onOpenQuickCapture();
        },
      },
      {
        id: 'act-theme',
        group: 'Actions',
        label: `Switch to ${theme === 'dark' ? 'Light' : 'Dark'} Theme`,
        icon: 'theme',
        run: () => {
          onToggleTheme();
          onClose();
        },
      },
      { id: 'nav-documents', group: 'Surfaces', label: 'Go to Documents & Knowledge', icon: 'documents', run: go('documents') },
      { id: 'nav-inbox', group: 'Surfaces', label: 'Go to Review Inbox', icon: 'inbox', run: go('inbox') },
      { id: 'nav-devices', group: 'Surfaces', label: 'Go to Devices', icon: 'devices', run: go('devices') },
      { id: 'nav-tasks', group: 'Surfaces', label: 'Go to Company Tasks', icon: 'tasks', run: go('tasks') },
      { id: 'nav-ops', group: 'Surfaces', label: 'Go to Ops Feed', icon: 'ops', run: go('ops') },
      { id: 'nav-factory', group: 'Surfaces', label: 'Go to Delivery Factory', icon: 'factory', run: go('factory') },
      { id: 'nav-ship', group: 'Surfaces', label: 'Go to Ship Matrix', icon: 'ship', run: go('ship') },
      { id: 'nav-board', group: 'Surfaces', label: 'Go to Delivery Board', icon: 'board', run: go('board') },
      { id: 'nav-projects', group: 'Surfaces', label: 'Go to Projects & Backlog', icon: 'projects', run: go('projects') },
      { id: 'nav-graph', group: 'Surfaces', label: 'Go to Graph & Timeline', icon: 'graph', run: go('graph') },
      { id: 'nav-workspace', group: 'Surfaces', label: 'Go to Workspace Tools', icon: 'workspace', run: go('workspace') },
      { id: 'nav-fleet', group: 'Surfaces', label: 'Go to Live Fleet & Schedules', icon: 'fleet', run: go('fleet') },
      { id: 'nav-standards', group: 'Surfaces', label: 'Go to Standards & Settings', icon: 'standards', run: go('standards') },
    ];

    const cardItems: PaletteItem[] = cards.map((card) => ({
      id: `card-${card.id}`,
      group: 'Cards',
      label: card.title,
      hint: `${card.edge_status} · ${card.assignee_handle}`,
      icon: card.status === 'needs_you' ? 'inbox' : 'board',
      run: go(card.status === 'needs_you' ? 'inbox' : 'board'),
    }));

    const opsItems: PaletteItem[] = opsEvents.slice(0, 20).map((evt) => ({
      id: `ops-${evt.id}`,
      group: 'Ops',
      label: evt.title,
      hint: `${evt.kind}${evt.repo ? ` · ${evt.repo}` : ''}`,
      icon: 'ops',
      run: go('ops'),
    }));

    const projectItems: PaletteItem[] = projects.map((project) => ({
      id: `prj-${project.id}`,
      group: 'Projects',
      label: project.name,
      hint: project.repo ?? project.status,
      icon: 'projects',
      run: go('projects'),
    }));

    const noteItems: PaletteItem[] = notes.map((note) => ({
      id: `note-${note.id}`,
      group: 'Documents',
      label: note.title,
      hint: note.source_agent ?? note.tags_list.join(', '),
      icon: 'note',
      run: go('documents'),
    }));

    const stdItems: PaletteItem[] = standards.map((std) => ({
      id: `std-${std.id}`,
      group: 'Standards',
      label: std.title,
      hint: std.uri,
      icon: 'standards',
      run: go('standards'),
    }));

    const fleetItems: PaletteItem[] = presence.map((node) => ({
      id: `node-${node.id}`,
      group: 'Fleet',
      label: `${node.handle} on ${node.machine_name}`,
      hint: node.status,
      icon: 'fleet',
      run: go('fleet'),
    }));

    const all = [...base, ...cardItems, ...projectItems, ...opsItems, ...noteItems, ...stdItems, ...fleetItems];
    const q = query.trim().toLowerCase();
    if (!q) return all.slice(0, 16);
    return all
      .filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          (item.hint?.toLowerCase().includes(q) ?? false) ||
          item.group.toLowerCase().includes(q),
      )
      .slice(0, 16);
  }, [
    cards,
    opsEvents,
    projects,
    notes,
    standards,
    presence,
    theme,
    query,
    onClose,
    onNavigate,
    onOpenQuickCapture,
    onToggleTheme,
  ]);

  if (!open) return null;

  const renderIcon = (kind: PaletteIcon) => {
    if (kind === 'theme') {
      return theme === 'dark' ? (
        <Sun className="h-4 w-4 text-[#FCD34D]" />
      ) : (
        <Moon className="text-ink-secondary h-4 w-4" />
      );
    }
    const icons: Record<Exclude<PaletteIcon, 'theme'>, ReactNode> = {
      documents: <FileText className="text-ink-muted h-4 w-4" />,
      inbox: <Inbox className="h-4 w-4 text-[#C25E0A] dark:text-[#FCD34D]" />,
      devices: <Laptop className="h-4 w-4 text-ink-muted" />,
      tasks: <Building2 className="h-4 w-4 text-[#124DA3] dark:text-[#85D0FF]" />,
      ops: <Activity className="h-4 w-4 text-[#124DA3] dark:text-[#85D0FF]" />,
      factory: <Factory className="h-4 w-4 text-[#124DA3] dark:text-[#85D0FF]" />,
      ship: <Ship className="h-4 w-4 text-[#065F46] dark:text-[#6EE7B7]" />,
      board: <Kanban className="h-4 w-4 text-[#124DA3] dark:text-[#85D0FF]" />,
      projects: <FolderKanban className="h-4 w-4 text-[#124DA3] dark:text-[#85D0FF]" />,
      graph: <GitFork className="h-4 w-4 text-ink-muted" />,
      workspace: <Layers className="h-4 w-4 text-ink-muted" />,
      fleet: <Radio className="h-4 w-4 text-[#065F46] dark:text-[#6EE7B7]" />,
      standards: <BookOpen className="text-ink-muted h-4 w-4" />,
      note: <FileText className="text-ink-muted h-4 w-4" />,
      capture: <Zap className="h-4 w-4 text-[#124DA3] dark:text-[#85D0FF]" />,
    };
    return icons[kind];
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Global Command Palette"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-start justify-center bg-[#0B1026]/65 px-4 pt-[12vh] backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="surface-panel w-full max-w-xl overflow-hidden rounded-2xl border shadow-2xl"
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3.5">
          <Search className="text-ink-muted h-4 w-4" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIdx((i) => Math.min(i + 1, Math.max(items.length - 1, 0)));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIdx((i) => Math.max(i - 1, 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                items[activeIdx]?.run();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              }
            }}
            placeholder="Search cards, ops, projects, notes, standards, or commands..."
            className="text-ink w-full bg-transparent text-sm placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <kbd className="surface-muted text-ink-muted rounded border px-1.5 py-0.5 text-[10px]">
            ESC
          </kbd>
        </div>

        <div className="max-h-80 overflow-y-auto p-2">
          {items.length === 0 ? (
            <p className="text-ink-muted py-8 text-center text-xs">No matches found.</p>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={item.run}
                className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left text-xs transition ${
                  idx === activeIdx ? 'surface-muted text-ink' : 'text-ink-secondary'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  {renderIcon(item.icon)}
                  <span className="truncate font-medium">{item.label}</span>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {item.hint && (
                    <span className="text-ink-muted max-w-[180px] truncate font-mono text-[11px]">
                      {item.hint}
                    </span>
                  )}
                  <span className="surface-panel text-ink-muted rounded border px-1.5 py-0.5 text-[10px]">
                    {item.group}
                  </span>
                </div>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
