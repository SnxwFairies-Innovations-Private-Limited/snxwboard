import { useMemo, useRef, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, Kanban, List, MoreHorizontal, Plus, Repeat, Search } from 'lucide-react';
import {
  ATTENTION,
  BLANK_TASK,
  buildCsv,
  buildShareText,
  CATEGORIES,
  companyName,
  EMPTY_FILTERS,
  filterTasks,
  formatDue,
  groupTasks,
  GROUP_WIDE,
  isOpen,
  isOverdue,
  localToday,
  monthEntries,
  monthGrid,
  parseBackup,
  relativeDue,
  REPEAT_LABELS,
  shiftMonth,
  STAGES,
  UNASSIGNED,
  type AttentionFilter,
  type CompanyTask,
  type CompanyTaskFields,
  type TaskFilters,
  type TaskStage,
} from '../lib/companyTasks';
import type { TeamApi } from '../lib/team';
import type { CompanyTasksState, ShowToast } from '../lib/useCompanyTasks';
import { CompanyTaskDialog } from './CompanyTaskDialog';
import { CompliancePresetsDialog } from './CompliancePresetsDialog';
import { TeamDialog } from './TeamDialog';

type ViewMode = 'list' | 'board' | 'calendar';

const VIEWS: { id: ViewMode; label: string; icon: typeof List }[] = [
  { id: 'list', label: 'List', icon: List },
  { id: 'board', label: 'Board', icon: Kanban },
  { id: 'calendar', label: 'Calendar', icon: CalendarDays },
];

const STAGE_TONE: Record<TaskStage, string> = {
  todo: 'surface-muted text-ink-secondary',
  doing: 'signal-running',
  blocked: 'signal-failed',
  review: 'signal-needs-you',
  done: 'signal-shipped',
};

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export interface CompanyTasksViewProps {
  state: CompanyTasksState;
  showToast: ShowToast;
  teamApi: TeamApi | null;
  linkOrigin: string | null;
  isDemo: boolean;
}

type OpenDialog =
  | { kind: 'task'; taskId: string | null; initial: CompanyTaskFields }
  | { kind: 'team' }
  | { kind: 'presets' };

function fieldsOf(task: CompanyTask): CompanyTaskFields {
  return Object.fromEntries(
    (Object.keys(BLANK_TASK) as (keyof CompanyTaskFields)[]).map((key) => [key, task[key]]),
  ) as unknown as CompanyTaskFields;
}

function download(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function CompanyTasksView({ state, showToast, teamApi, linkOrigin, isDemo }: CompanyTasksViewProps) {
  const { board, loadState, revision, actions } = state;
  const today = localToday();
  const [filters, setFilters] = useState<TaskFilters>(EMPTY_FILTERS);
  const [view, setView] = useState<ViewMode>('list');
  const [month, setMonth] = useState(today.slice(0, 7));
  const [day, setDay] = useState<string | null>(null);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const menuRef = useRef<HTMLDetailsElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const { base, inCompany, shown } = useMemo(() => filterTasks(board, filters, today), [board, filters, today]);
  const setFilter = (patch: Partial<TaskFilters>) => setFilters((prev) => ({ ...prev, ...patch }));

  const companyRows = useMemo(() => {
    const row = (id: string, name: string, tasks: CompanyTask[]) => {
      const open = tasks.filter(isOpen).length;
      return { id, name, open, total: tasks.length, percent: tasks.length ? Math.round(((tasks.length - open) / tasks.length) * 100) : 0 };
    };
    return [
      row('', 'All companies', base),
      ...board.companies.map((company) =>
        row(company.id, company.name, base.filter((task) => task.company_id === company.id)),
      ),
      row(GROUP_WIDE, 'Group-wide', base.filter((task) => task.company_id === null)),
    ];
  }, [base, board.companies]);

  const openTask = (task: CompanyTask) => setDialog({ kind: 'task', taskId: task.id, initial: fieldsOf(task) });
  const newTask = (extra: Partial<CompanyTaskFields> = {}) =>
    setDialog({
      kind: 'task',
      taskId: null,
      initial: {
        ...BLANK_TASK,
        company_id: filters.companyId && filters.companyId !== GROUP_WIDE ? filters.companyId : null,
        owner: filters.owner && filters.owner !== UNASSIGNED ? filters.owner : null,
        category: filters.category || BLANK_TASK.category,
        kind: filters.attention === 'testing' ? 'test' : 'work',
        ...extra,
      },
    });

  const copyList = async () => {
    const text = buildShareText(shown, board.companies, today, filters.owner);
    if (!text) return showToast('There are no open tasks to copy.');
    try {
      await navigator.clipboard.writeText(text);
      showToast('Copied. Paste it in WhatsApp.');
    } catch {
      showToast('Copy is blocked in this browser.');
    }
  };

  const saveBackup = async () => {
    const backup = await actions.exportBackup();
    if (backup) download(`company-tasks-${today}.json`, JSON.stringify(backup, null, 2), 'application/json');
  };

  const restoreFile = async (file: File | undefined) => {
    if (!file) return;
    const backup = parseBackup(await file.text());
    if (backup) await actions.restoreBackup(backup);
    else showToast('This file is not a company tasks backup.');
  };

  const menu: { label: string; run: () => void }[] = [
    { label: 'Add compliance dates', run: () => setDialog({ kind: 'presets' }) },
    { label: 'Copy list for WhatsApp', run: () => void copyList() },
    {
      label: 'Export to Excel (CSV)',
      run: () => download(`company-tasks-${today}.csv`, buildCsv(shown, board.companies), 'text/csv;charset=utf-8'),
    },
    { label: 'Save a backup', run: () => void saveBackup() },
    ...(teamApi || isDemo ? [{ label: 'Restore a backup', run: () => fileRef.current?.click() }] : []),
  ];

  const editing = dialog?.kind === 'task' ? (board.tasks.find((task) => task.id === dialog.taskId) ?? null) : null;
  const filtered = Object.values(filters).some(Boolean);

  if (loadState !== 'ready') {
    return (
      <div role="status" className="surface-panel text-ink-muted rounded-2xl border px-4 py-16 text-center text-sm">
        {loadState === 'loading' ? 'Loading tasks…' : 'Company tasks could not be loaded.'}
        {loadState === 'error' && (
          <button
            type="button"
            onClick={() => void state.refresh()}
            className="btn-secondary mx-auto mt-3 block rounded-lg px-4 py-2 text-sm font-semibold"
          >
            Try again
          </button>
        )}
      </div>
    );
  }

  const rowProps = { board, today, actions, onOpen: openTask };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-ink text-xl font-semibold">Company tasks</h1>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setDialog({ kind: 'team' })}
            className="surface-muted text-ink-secondary rounded-xl border px-3 py-2 text-sm font-medium"
          >
            Team
          </button>
          <details
            ref={menuRef}
            className="relative"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false;
            }}
          >
            <summary
              aria-label="More actions"
              className="surface-muted text-ink-secondary flex cursor-pointer list-none items-center rounded-xl border px-3 py-2 [&::-webkit-details-marker]:hidden"
            >
              <MoreHorizontal className="h-5 w-5" />
            </summary>
            <div className="surface-panel absolute left-0 z-20 mt-1 w-60 sm:right-0 sm:left-auto rounded-xl border p-1 shadow-xl">
              {menu.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => {
                    if (menuRef.current) menuRef.current.open = false;
                    item.run();
                  }}
                  className="text-ink block w-full rounded-lg px-3 py-2 text-left text-sm hover:bg-[var(--bg-surface-muted)]"
                >
                  {item.label}
                </button>
              ))}
            </div>
          </details>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            aria-label="Backup file"
            className="hidden"
            onChange={(e) => {
              void restoreFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => newTask()}
            className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-semibold"
          >
            <Plus className="h-4 w-4" /> New task
          </button>
        </div>
      </div>

      <div className="grid gap-5 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <aside className="hidden lg:block">
          <ul className="space-y-1">
            {companyRows.map((company) => {
              const active = filters.companyId === company.id;
              return (
                <li key={company.id || 'every'}>
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilter({ companyId: company.id })}
                    className={`w-full rounded-xl border px-3 py-2 text-left ${active ? 'surface-panel' : 'border-transparent hover:bg-[var(--bg-surface-muted)]'}`}
                  >
                    <span className="flex items-center justify-between gap-2 text-sm">
                      <span className={`truncate ${active ? 'text-ink font-semibold' : 'text-ink-secondary'}`}>{company.name}</span>
                      <span className="text-ink-muted tabular-nums">{company.open}</span>
                    </span>
                    {company.total > 0 && (
                      <span
                        role="img"
                        aria-label={`${company.percent}% done`}
                        className="mt-1.5 block h-1 overflow-hidden rounded-full bg-[var(--border-subtle)]"
                      >
                        <span className="dot-shipped block h-full" style={{ width: `${company.percent}%` }} />
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </aside>

        <div className="min-w-0 space-y-4">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            {(Object.keys(ATTENTION) as AttentionFilter[]).map((key) => {
              const count = inCompany.filter((task) => ATTENTION[key].match(task, today)).length;
              const active = filters.attention === key;
              const urgent = count > 0 && (key === 'overdue' || key === 'blocked');
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFilter({ attention: active ? '' : key })}
                  className={`rounded-xl border px-3 py-2.5 text-left first:col-span-2 sm:first:col-span-1 ${active ? 'btn-secondary' : urgent ? 'signal-failed' : 'surface-panel text-ink'}`}
                >
                  <span className="block text-xl font-semibold tabular-nums">{count}</span>
                  <span className="block text-xs">{ATTENTION[key].label}</span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="field-input flex basis-full items-center gap-2 rounded-lg border px-3 sm:min-w-44 sm:flex-1 sm:basis-0">
              <Search className="text-ink-muted h-4 w-4 shrink-0" />
              <input
                type="search"
                aria-label="Search tasks"
                placeholder="Search"
                value={filters.query}
                onChange={(e) => setFilter({ query: e.target.value })}
                className="w-full bg-transparent py-2 text-sm focus:outline-none"
              />
            </label>
            <select
              aria-label="Company"
              value={filters.companyId}
              onChange={(e) => setFilter({ companyId: e.target.value })}
              className="field-input min-w-0 flex-1 basis-full rounded-lg border px-2 py-2 text-sm sm:basis-0 lg:hidden"
            >
              {companyRows.map((company) => (
                <option key={company.id || 'every'} value={company.id}>
                  {company.name} ({company.open})
                </option>
              ))}
            </select>
            <select
              aria-label="Person"
              value={filters.owner}
              onChange={(e) => setFilter({ owner: e.target.value })}
              className="field-input min-w-0 flex-1 rounded-lg border px-2 py-2 text-sm sm:flex-none"
            >
              <option value="">Everyone</option>
              {board.people.map((name) => (
                <option key={name}>{name}</option>
              ))}
              <option value={UNASSIGNED}>Unassigned</option>
            </select>
            <select
              aria-label="Category"
              value={filters.category}
              onChange={(e) => setFilter({ category: e.target.value })}
              className="field-input min-w-0 flex-1 rounded-lg border px-2 py-2 text-sm sm:flex-none"
            >
              <option value="">All categories</option>
              {CATEGORIES.map((category) => (
                <option key={category}>{category}</option>
              ))}
            </select>
            <div role="group" aria-label="View" className="surface-muted flex basis-full rounded-lg border p-0.5 sm:basis-auto">
              {VIEWS.map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={view === id}
                  onClick={() => setView(id)}
                  className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm ${view === id ? 'btn-secondary font-semibold' : 'text-ink-secondary'}`}
                >
                  <Icon className="h-4 w-4" />
                  {label}
                </button>
              ))}
            </div>
          </div>

          {shown.length === 0 && view !== 'calendar' ? (
            <div className="surface-panel rounded-2xl border px-4 py-12 text-center">
              <p className="text-ink text-sm font-medium">{filtered ? 'No tasks match.' : 'No tasks yet.'}</p>
              <button
                type="button"
                onClick={() => (filtered ? setFilters(EMPTY_FILTERS) : newTask())}
                className="btn-secondary mt-3 rounded-lg px-4 py-2 text-sm font-semibold"
              >
                {filtered ? 'Show all tasks' : 'Add the first task'}
              </button>
            </div>
          ) : view === 'list' ? (
            <div className="space-y-4">
              {groupTasks(shown, today).map((group) => (
                <details
                  key={`${group.id}-${filters.query ? 'search' : ''}`}
                  open={!group.collapsed || Boolean(filters.query)}
                  className="surface-panel rounded-2xl border"
                >
                  <summary
                    className={`cursor-pointer px-4 py-2.5 text-sm font-semibold ${group.id === 'overdue' ? 'text-[var(--sig-failed-fg)]' : 'text-ink'}`}
                  >
                    {group.label} <span className="text-ink-muted font-normal tabular-nums">{group.tasks.length}</span>
                  </summary>
                  <ul className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
                    {group.tasks.map((task) => (
                      <TaskRow key={task.id} task={task} {...rowProps} />
                    ))}
                  </ul>
                </details>
              ))}
            </div>
          ) : view === 'board' ? (
            <div className="-mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-2 sm:mx-0 sm:px-0">
              {STAGES.map((stage) => {
                const tasks = shown.filter((task) => task.stage === stage.id);
                return (
                  <section key={stage.id} aria-label={stage.label} className="surface-muted w-64 shrink-0 snap-start rounded-2xl border p-2 xl:w-auto xl:min-w-0 xl:flex-1">
                    <h2 className="text-ink px-1 pb-2 text-sm font-semibold">
                      {stage.label} <span className="text-ink-muted font-normal">{tasks.length}</span>
                    </h2>
                    <ul className="space-y-2">
                      {tasks.slice(0, 100).map((task) => (
                        <li key={task.id} className="surface-panel space-y-2 rounded-xl border p-3">
                          <TaskSummary task={task} {...rowProps} />
                          <StageSelect task={task} {...rowProps} />
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              })}
            </div>
          ) : (
            <Calendar
              month={month}
              today={today}
              day={day}
              entries={monthEntries(shown, board.tasks, month)}
              onMonth={(next) => {
                setMonth(next);
                setDay(null);
              }}
              onDay={setDay}
              onOpen={openTask}
              onAdd={(due_date) => newTask({ due_date })}
              companyOf={(task) => companyName(task.company_id, board.companies)}
            />
          )}
        </div>
      </div>

      {dialog?.kind === 'task' && (dialog.taskId === null || editing) && (
        <CompanyTaskDialog
          key={dialog.taskId ?? 'new'}
          task={editing}
          initial={dialog.initial}
          board={board}
          revision={revision}
          actions={actions}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'team' && (
        <TeamDialog
          board={board}
          actions={actions}
          teamApi={teamApi}
          linkOrigin={linkOrigin}
          isDemo={isDemo}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'presets' && (
        <CompliancePresetsDialog
          board={board}
          companyId={filters.companyId && filters.companyId !== GROUP_WIDE ? filters.companyId : null}
          actions={actions}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

interface RowProps {
  task: CompanyTask;
  board: CompanyTasksState['board'];
  today: string;
  actions: CompanyTasksState['actions'];
  onOpen: (task: CompanyTask) => void;
}

function TaskSummary({ task, board, today, onOpen }: RowProps) {
  const done = task.steps.filter((step) => step.done).length;
  const overdue = isOverdue(task, today);
  return (
    <button type="button" onClick={() => onOpen(task)} className="block w-full min-w-0 text-left">
      <span className="text-ink block text-sm font-medium break-words hover:underline">{task.title}</span>
      <span className="text-ink-muted mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
        <span>{companyName(task.company_id, board.companies)}</span>
        {task.kind === 'test' && <span className="signal-running rounded-full border px-2">Testing</span>}
        {task.priority === 'high' && isOpen(task) && (
          <span className="signal-needs-you rounded-full border px-2">High priority</span>
        )}
        {task.due_date && (
          <span className={overdue ? 'font-semibold text-[var(--sig-failed-fg)]' : ''}>
            {formatDue(task.due_date, today)}
            {isOpen(task) && ` (${relativeDue(task.due_date, today)})`}
          </span>
        )}
        {task.repeat_rule !== 'none' && (
          <span className="inline-flex items-center gap-1">
            <Repeat className="h-3 w-3" /> {REPEAT_LABELS[task.repeat_rule]}
          </span>
        )}
        {task.steps.length > 0 && (
          <span>
            {done} of {task.steps.length} steps
          </span>
        )}
      </span>
      {task.last_update && (
        <span className="text-ink-secondary mt-1 block text-xs break-words">Latest: {task.last_update}</span>
      )}
    </button>
  );
}

function StageSelect({ task, actions }: RowProps) {
  return (
    <select
      aria-label={`Stage of ${task.title}`}
      value={task.stage}
      onChange={(e) => void actions.update(task, { stage: e.target.value as TaskStage })}
      className={`min-w-0 flex-1 rounded-lg border px-2 py-1.5 text-sm sm:w-32 sm:flex-none ${STAGE_TONE[task.stage]}`}
    >
      {STAGES.map((stage) => (
        <option key={stage.id} value={stage.id}>
          {stage.label}
        </option>
      ))}
    </select>
  );
}

function TaskRow(props: RowProps) {
  const { task, board, actions } = props;
  const people = task.owner && !board.people.includes(task.owner) ? [...board.people, task.owner] : board.people;
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <TaskSummary {...props} />
      </div>
      <div className="flex gap-2">
        <select
          aria-label={`Who does ${task.title}`}
          value={task.owner ?? ''}
          onChange={(e) => void actions.update(task, { owner: e.target.value || null })}
          className="field-input min-w-0 flex-1 rounded-lg border px-2 py-1.5 text-sm sm:w-32 sm:flex-none"
        >
          <option value="">Unassigned</option>
          {people.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <StageSelect {...props} />
      </div>
    </li>
  );
}

interface CalendarProps {
  month: string;
  today: string;
  day: string | null;
  entries: ReturnType<typeof monthEntries>;
  onMonth: (month: string) => void;
  onDay: (day: string | null) => void;
  onOpen: (task: CompanyTask) => void;
  onAdd: (day: string) => void;
  companyOf: (task: CompanyTask) => string;
}

function Calendar({ month, today, day, entries, onMonth, onDay, onOpen, onAdd, companyOf }: CalendarProps) {
  const { leading, days } = monthGrid(month);
  const listed = day ? entries.filter((entry) => entry.date === day) : entries;
  const label = new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return (
    <div className="surface-panel space-y-3 rounded-2xl border p-3 sm:p-4">
      <div className="flex items-center gap-2">
        <button type="button" aria-label="Previous month" onClick={() => onMonth(shiftMonth(month, -1))} className="surface-muted rounded-lg border p-2">
          <ChevronLeft className="h-4 w-4" />
        </button>
        <h2 className="text-ink min-w-36 text-center text-sm font-semibold">{label}</h2>
        <button type="button" aria-label="Next month" onClick={() => onMonth(shiftMonth(month, 1))} className="surface-muted rounded-lg border p-2">
          <ChevronRight className="h-4 w-4" />
        </button>
        {month !== today.slice(0, 7) && (
          <button type="button" onClick={() => onMonth(today.slice(0, 7))} className="text-ink-secondary px-2 text-sm underline">
            This month
          </button>
        )}
      </div>
      <div className="grid grid-cols-7 gap-1">
        {WEEKDAYS.map((name) => (
          <span key={name} className="text-ink-muted text-center text-xs">
            {name}
          </span>
        ))}
        {Array.from({ length: leading }, (_, index) => (
          <span key={`blank-${index}`} />
        ))}
        {days.map((date) => {
          const items = entries.filter((entry) => entry.date === date);
          const late = items.some((entry) => !entry.projected && isOverdue(entry.task, today));
          return (
            <button
              key={date}
              type="button"
              aria-pressed={day === date}
              aria-label={`${formatDue(date, today)}, ${items.length} ${items.length === 1 ? 'task' : 'tasks'}`}
              onClick={() => onDay(day === date ? null : date)}
              className={`flex min-h-14 min-w-0 flex-col rounded-lg border p-1 text-left sm:min-h-20 sm:p-1.5 ${day === date ? 'btn-secondary' : date === today ? 'signal-running' : 'surface-muted text-ink'}`}
            >
              <span className="text-xs tabular-nums">{Number(date.slice(8))}</span>
              {items.length > 0 && (
                <span className={`mt-auto self-start rounded-full border px-1.5 text-xs font-semibold sm:hidden ${late ? 'signal-failed' : 'signal-running'}`}>
                  {items.length}
                </span>
              )}
              <span className="mt-0.5 hidden min-w-0 space-y-0.5 sm:block">
                {items.slice(0, 2).map((entry) => (
                  <span
                    key={entry.task.id}
                    className={`block truncate text-[11px] ${entry.projected ? 'italic opacity-75' : ''} ${late && day !== date ? 'text-[var(--sig-failed-fg)]' : ''}`}
                  >
                    {entry.task.title}
                  </span>
                ))}
                {items.length > 2 && <span className="block text-[11px]">+{items.length - 2} more</span>}
              </span>
            </button>
          );
        })}
      </div>
      <div className="flex items-center justify-between gap-2 pt-1">
        <h3 className="text-ink text-sm font-semibold">{day ? formatDue(day, today) : label}</h3>
        {day && (
          <button type="button" onClick={() => onAdd(day)} className="surface-muted text-ink-secondary inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 text-sm">
            <Plus className="h-4 w-4" /> Add on this day
          </button>
        )}
      </div>
      <ul className="divide-y divide-[var(--border-subtle)]">
        {listed.map((entry) => (
          <li key={`${entry.task.id}-${entry.date}`}>
            <button type="button" onClick={() => onOpen(entry.task)} className="flex w-full items-baseline gap-3 py-2 text-left text-sm">
              <span className="text-ink-muted w-14 shrink-0">{formatDue(entry.date, today)}</span>
              <span className="min-w-0">
                <span className="text-ink block font-medium break-words">{entry.task.title}</span>
                <span className="text-ink-muted block text-xs">
                  {companyOf(entry.task)}
                  {entry.projected ? ' · expected, repeats' : isOpen(entry.task) ? '' : ' · done'}
                </span>
              </span>
            </button>
          </li>
        ))}
        {listed.length === 0 && <li className="text-ink-muted py-3 text-sm">Nothing due.</li>}
      </ul>
    </div>
  );
}
