import { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  FolderKanban,
  ListFilter,
  Plus,
  Search,
  Trash2,
  Users,
} from 'lucide-react';
import { SafeText } from './SafeText';
import type {
  Card,
  CardPriority,
  CreateProjectPayload,
  PatchCardPayload,
  Project,
  ProjectStatus,
  UpdateProjectPayload,
} from '../lib/types';

export interface ProjectsAndBacklogViewProps {
  projects: Project[];
  cards: Card[];
  onCreateProject: (payload: CreateProjectPayload) => Promise<void>;
  onUpdateProject: (id: string, payload: UpdateProjectPayload) => Promise<void>;
  onDeleteProject: (id: string) => Promise<void>;
  onPatchCard: (id: string, payload: PatchCardPayload) => Promise<void>;
}

type SubView = 'projects' | 'backlog' | 'workload';
type SortKey = 'updated' | 'priority' | 'due_date' | 'title';

const PRIORITY_RANK: Record<CardPriority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const PRIORITY_PILL: Record<CardPriority, string> = {
  urgent: 'signal-failed',
  high: 'signal-needs-you',
  medium: 'signal-running',
  low: 'surface-muted text-ink-secondary',
};

const PROJECT_COLORS = ['#3D6BFF', '#10B981', '#F59E0B', '#EC4899', '#8B5CF6'];

export function ProjectsAndBacklogView({
  projects,
  cards,
  onCreateProject,
  onUpdateProject,
  onDeleteProject,
  onPatchCard,
}: ProjectsAndBacklogViewProps) {
  const [subView, setSubView] = useState<SubView>('projects');
  const [name, setName] = useState('');
  const [repo, setRepo] = useState('');
  const [description, setDescription] = useState('');
  const [color, setColor] = useState(PROJECT_COLORS[0]);
  const [targetDate, setTargetDate] = useState('');
  const [saving, setSaving] = useState(false);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [priorityFilter, setPriorityFilter] = useState('all');
  const [sortBy, setSortBy] = useState<SortKey>('updated');

  const projectMap = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );

  const filteredCards = useMemo(() => {
    const q = search.trim().toLowerCase();
    return cards
      .filter((c) => {
        if (statusFilter !== 'all' && c.edge_status !== statusFilter) return false;
        if (priorityFilter !== 'all' && (c.priority ?? 'medium') !== priorityFilter) return false;
        if (!q) return true;
        return (
          c.title.toLowerCase().includes(q) ||
          c.repo.toLowerCase().includes(q) ||
          c.assignee_handle.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (sortBy === 'priority') {
          return PRIORITY_RANK[a.priority ?? 'medium'] - PRIORITY_RANK[b.priority ?? 'medium'];
        }
        if (sortBy === 'due_date') {
          return (a.due_date ?? '9999-12-31').localeCompare(b.due_date ?? '9999-12-31');
        }
        if (sortBy === 'title') {
          return a.title.localeCompare(b.title);
        }
        return b.updated_at.localeCompare(a.updated_at);
      });
  }, [cards, priorityFilter, search, sortBy, statusFilter]);

  const workloadRows = useMemo(() => {
    const map = new Map<
      string,
      {
        handle: string;
        running: number;
        needs_you: number;
        ready: number;
        blocked: number;
        shipped: number;
        total: number;
        minutes: number;
      }
    >();
    for (const card of cards) {
      const handle = card.assignee_handle || 'unassigned';
      const entry = map.get(handle) ?? {
        handle,
        running: 0,
        needs_you: 0,
        ready: 0,
        blocked: 0,
        shipped: 0,
        total: 0,
        minutes: 0,
      };
      entry[card.status] += 1;
      entry.total += 1;
      entry.minutes += card.estimated_minutes ?? 0;
      map.set(handle, entry);
    }
    return [...map.values()].sort((a, b) => b.total - a.total);
  }, [cards]);

  const maxWorkload = useMemo(
    () => Math.max(1, ...workloadRows.map((r) => r.total)),
    [workloadRows],
  );

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      await onCreateProject({
        name: name.trim(),
        repo: repo.trim() || undefined,
        description: description.trim() || undefined,
        color,
        target_date: targetDate || undefined,
      });
      setName('');
      setRepo('');
      setDescription('');
      setTargetDate('');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label="Projects, Backlog, and Workload" className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-ink flex items-center gap-2 text-lg font-semibold tracking-tight">
            <FolderKanban className="h-5 w-5" />
            Projects & Backlog
          </h1>
          <p className="text-ink-muted text-xs">
            Group cards into milestones, triage the table backlog, and inspect per-agent workload.
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {(
            [
              { id: 'projects', label: 'Projects', icon: FolderKanban },
              { id: 'backlog', label: 'Backlog & Table', icon: ListFilter },
              { id: 'workload', label: 'Workload', icon: Users },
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

      {subView === 'projects' && (
        <div className="space-y-5">
          <form
            onSubmit={(e) => void handleCreate(e)}
            className="surface-panel grid gap-3 rounded-2xl border p-4 sm:grid-cols-2 lg:grid-cols-6"
          >
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Project name"
              aria-label="Project name"
              className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none lg:col-span-2"
            />
            <input
              type="text"
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              placeholder="owner/repo"
              aria-label="Project repository"
              className="surface-muted text-ink rounded-xl border px-3 py-2 font-mono text-xs focus:outline-none"
            />
            <input
              type="date"
              value={targetDate}
              onChange={(e) => setTargetDate(e.target.value)}
              aria-label="Target date"
              className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none"
            />
            <div className="flex items-center gap-1.5">
              {PROJECT_COLORS.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  aria-label={`Select color ${swatch}`}
                  onClick={() => setColor(swatch)}
                  className={`h-6 w-6 rounded-full border-2 transition ${
                    color === swatch ? 'scale-110 border-[var(--text-primary)]' : 'border-transparent'
                  }`}
                  style={{ backgroundColor: swatch }}
                />
              ))}
            </div>
            <button
              type="submit"
              disabled={saving}
              className="btn-cruising inline-flex items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold transition disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              {saving ? 'Adding…' : 'Create'}
            </button>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short description or goal..."
              aria-label="Project description"
              className="surface-muted text-ink rounded-xl border px-3 py-2 text-xs focus:outline-none sm:col-span-2 lg:col-span-6"
            />
          </form>

          {projects.length === 0 ? (
            <div className="surface-panel rounded-2xl border p-8 text-center text-xs text-ink-muted">
              No projects created yet.
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
              {projects.map((project) => {
                const total = Math.max(project.counts.total, 0);
                const pct = total > 0 ? Math.round((project.counts.done / total) * 100) : 0;
                const nextStatus: ProjectStatus =
                  project.status === 'active'
                    ? 'paused'
                    : project.status === 'paused'
                      ? 'archived'
                      : 'active';
                return (
                  <article key={project.id} className="surface-panel flex flex-col justify-between rounded-2xl border p-4">
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span
                            className="h-3 w-3 shrink-0 rounded-full"
                            style={{ backgroundColor: project.color }}
                          />
                          <h2 className="text-ink text-sm font-semibold">
                            <SafeText text={project.name} />
                          </h2>
                        </div>
                        <button
                          type="button"
                          onClick={() => void onUpdateProject(project.id, { status: nextStatus })}
                          className="surface-muted text-ink-secondary rounded-full border px-2 py-0.5 font-mono text-[10px] hover:opacity-90"
                        >
                          {project.status}
                        </button>
                      </div>
                      {project.repo && (
                        <p className="text-ink-muted font-mono text-[11px]">{project.repo}</p>
                      )}
                      {project.description && (
                        <p className="text-ink-secondary text-xs">
                          <SafeText text={project.description} />
                        </p>
                      )}
                    </div>

                    <div className="mt-4 space-y-2">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-ink-muted tabular-nums">
                          {project.counts.done}/{project.counts.total} done
                        </span>
                        <span className="text-ink font-mono font-semibold tabular-nums">
                          {pct}%
                        </span>
                      </div>
                      <div className="surface-muted h-2 w-full overflow-hidden rounded-full">
                        <div
                          className="h-full rounded-full transition-all"
                          style={{ width: `${pct}%`, backgroundColor: project.color }}
                        />
                      </div>
                      <div className="flex items-center justify-between pt-1 text-[11px] text-ink-muted">
                        <span className="tabular-nums">
                          {project.counts.running} run · {project.counts.review} review ·{' '}
                          {project.counts.blocked} blocked
                        </span>
                        <button
                          type="button"
                          onClick={() => void onDeleteProject(project.id)}
                          aria-label={`Delete ${project.name}`}
                          className="rounded-lg p-1 hover:bg-[var(--bg-surface-muted)] hover:text-[#B91C1C] dark:hover:text-[#FCA5A5]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {subView === 'backlog' && (
        <div className="space-y-4">
          <div className="surface-panel flex flex-wrap items-center gap-2.5 rounded-2xl border p-3">
            <label className="surface-muted flex min-w-[200px] flex-1 items-center gap-2 rounded-xl border px-3 py-1.5">
              <Search className="text-ink-muted h-3.5 w-3.5" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search backlog cards..."
                className="text-ink w-full bg-transparent text-xs focus:outline-none"
              />
            </label>
            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="surface-muted text-ink rounded-xl border px-2.5 py-1.5 text-xs focus:outline-none"
            >
              <option value="all">All statuses</option>
              <option value="triage">triage</option>
              <option value="todo">todo</option>
              <option value="ready">ready</option>
              <option value="running">running</option>
              <option value="blocked">blocked</option>
              <option value="review">review</option>
              <option value="done">done</option>
            </select>
            <select
              aria-label="Filter by priority"
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value)}
              className="surface-muted text-ink rounded-xl border px-2.5 py-1.5 text-xs focus:outline-none"
            >
              <option value="all">All priorities</option>
              <option value="urgent">urgent</option>
              <option value="high">high</option>
              <option value="medium">medium</option>
              <option value="low">low</option>
            </select>
            <select
              aria-label="Sort backlog"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortKey)}
              className="surface-muted text-ink rounded-xl border px-2.5 py-1.5 text-xs focus:outline-none"
            >
              <option value="updated">Sort: Updated</option>
              <option value="priority">Sort: Priority</option>
              <option value="due_date">Sort: Due date</option>
              <option value="title">Sort: Title</option>
            </select>
          </div>

          <div className="surface-panel overflow-x-auto rounded-2xl border">
            <table className="w-full min-w-[740px] text-left text-xs">
              <thead>
                <tr className="text-ink-muted border-b border-[var(--border-subtle)] text-[11px]">
                  <th className="px-4 py-3 font-medium">Card</th>
                  <th className="px-3 py-3 font-medium">Project</th>
                  <th className="px-3 py-3 font-medium">Priority</th>
                  <th className="px-3 py-3 font-medium">Status</th>
                  <th className="px-3 py-3 font-medium">Assignee</th>
                  <th className="px-3 py-3 font-medium">Due</th>
                  <th className="px-3 py-3 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {filteredCards.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="text-ink-muted px-4 py-8 text-center">
                      No cards match your filters.
                    </td>
                  </tr>
                ) : (
                  filteredCards.map((card) => {
                    const project = card.project_id ? projectMap.get(card.project_id) : undefined;
                    const priority = card.priority ?? 'medium';
                    const canPromote = card.edge_status === 'triage' || card.edge_status === 'todo';
                    return (
                      <tr key={card.id}>
                        <td className="px-4 py-3">
                          <p className="text-ink font-medium">
                            <SafeText text={card.title} />
                          </p>
                          {card.repo && (
                            <p className="text-ink-muted mt-0.5 font-mono text-[10px]">
                              {card.repo}
                            </p>
                          )}
                        </td>
                        <td className="px-3 py-3">
                          {project ? (
                            <span className="inline-flex items-center gap-1.5 text-[11px]">
                              <span
                                className="h-2 w-2 rounded-full"
                                style={{ backgroundColor: project.color }}
                              />
                              {project.name}
                            </span>
                          ) : (
                            <span className="text-ink-muted">—</span>
                          )}
                        </td>
                        <td className="px-3 py-3">
                          <span
                            className={`inline-flex rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${PRIORITY_PILL[priority]}`}
                          >
                            {priority}
                          </span>
                        </td>
                        <td className="text-ink-secondary px-3 py-3 font-mono text-[11px]">
                          {card.edge_status}
                        </td>
                        <td className="text-ink-secondary px-3 py-3 font-mono text-[11px]">
                          {card.assignee_handle}
                        </td>
                        <td className="text-ink-muted px-3 py-3 font-mono text-[11px] tabular-nums">
                          {card.due_date ? card.due_date.slice(0, 10) : '—'}
                        </td>
                        <td className="px-3 py-3 text-right">
                          {canPromote ? (
                            <button
                              type="button"
                              onClick={() =>
                                void onPatchCard(card.id, { status: 'ready', version: card.version })
                              }
                              className="btn-secondary inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium"
                            >
                              Promote
                              <ArrowUpRight className="h-3 w-3" />
                            </button>
                          ) : (
                            <span className="text-ink-muted text-[11px]">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {subView === 'workload' && (
        <div className="surface-panel space-y-4 rounded-2xl border p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <h2 className="text-ink font-semibold">Assignee distribution</h2>
            <div className="text-ink-muted flex flex-wrap items-center gap-3 text-[11px]">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-[#3D6BFF]" /> Running
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-[#F59E0B]" /> Needs you
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-[#64748B]" /> Ready
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-[#EF4444]" /> Blocked
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-[#10B981]" /> Shipped
              </span>
            </div>
          </div>
          {workloadRows.length === 0 ? (
            <p className="text-ink-muted py-6 text-center text-xs">No cards assigned yet.</p>
          ) : (
            <div className="space-y-3">
              {workloadRows.map((row) => (
                <div key={row.handle} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-ink font-mono font-medium">{row.handle}</span>
                    <span className="text-ink-muted font-mono text-[11px] tabular-nums">
                      {row.total} cards
                      {row.minutes > 0 ? ` · ${(row.minutes / 60).toFixed(1)}h est` : ''}
                    </span>
                  </div>
                  <div className="surface-muted flex h-3 w-full overflow-hidden rounded-full">
                    {[
                      { count: row.running, color: '#3D6BFF', label: 'running' },
                      { count: row.needs_you, color: '#F59E0B', label: 'needs_you' },
                      { count: row.ready, color: '#64748B', label: 'ready' },
                      { count: row.blocked, color: '#EF4444', label: 'blocked' },
                      { count: row.shipped, color: '#10B981', label: 'shipped' },
                    ]
                      .filter((seg) => seg.count > 0)
                      .map((seg) => (
                        <div
                          key={seg.label}
                          title={`${seg.label}: ${seg.count}`}
                          style={{
                            width: `${(seg.count / maxWorkload) * 100}%`,
                            backgroundColor: seg.color,
                          }}
                        />
                      ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
