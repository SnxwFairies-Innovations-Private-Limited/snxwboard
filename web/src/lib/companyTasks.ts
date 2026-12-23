import { addDays, dayDiff, nextDueDate, type RepeatRule } from './recurrence';

export const STAGES = [
  { id: 'todo', label: 'To do' },
  { id: 'doing', label: 'In progress' },
  { id: 'blocked', label: 'Blocked' },
  { id: 'review', label: 'CEO review' },
  { id: 'done', label: 'Done' },
] as const;
export type TaskStage = (typeof STAGES)[number]['id'];

export const PRIORITIES = [
  { id: 'high', label: 'High' },
  { id: 'normal', label: 'Normal' },
  { id: 'low', label: 'Low' },
] as const;
export type TaskPriority = (typeof PRIORITIES)[number]['id'];

export const KINDS = [
  { id: 'work', label: 'Work' },
  { id: 'test', label: 'Testing' },
] as const;
export type TaskKind = (typeof KINDS)[number]['id'];

export const CATEGORIES = [
  'Notice',
  'Registration',
  'Banking',
  'Compliance',
  'Digital',
  'Marketing',
  'HR',
  'Documents',
  'CEO task',
  'Other',
] as const;

export const REPEAT_LABELS: Record<RepeatRule, string> = {
  none: 'Does not repeat',
  weekly: 'Weekly',
  monthly: 'Monthly',
  quarterly: 'Every 3 months',
  yearly: 'Yearly',
  tds: 'Monthly (TDS dates)',
  tds_return: 'Quarterly (TDS return dates)',
};

export const GROUP_WIDE = 'all';
export const UNASSIGNED = '-';

export interface TaskStep {
  text: string;
  done: boolean;
}

export interface Company {
  id: string;
  name: string;
  full_name: string | null;
}

export interface CompanyTask {
  id: string;
  title: string;
  company_id: string | null;
  category: string;
  kind: TaskKind;
  link: string;
  owner: string | null;
  stage: TaskStage;
  priority: TaskPriority;
  due_date: string | null;
  due_day: number | null;
  repeat_rule: RepeatRule;
  note: string;
  proof: string;
  steps: TaskStep[];
  last_update: string | null;
  last_update_by: string | null;
  last_update_at: string | null;
  done_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CompanyTaskUpdate {
  id: string;
  task_id: string;
  actor: string;
  body: string;
  created_at: string;
}

export interface CompanyTaskBoard {
  tasks: CompanyTask[];
  companies: Company[];
  people: string[];
}

export type CompanyTaskFields = Pick<
  CompanyTask,
  | 'title'
  | 'company_id'
  | 'category'
  | 'kind'
  | 'link'
  | 'owner'
  | 'stage'
  | 'priority'
  | 'due_date'
  | 'repeat_rule'
  | 'note'
  | 'proof'
  | 'steps'
>;

export interface CompanyTaskChange {
  task: CompanyTask;
  next_task: CompanyTask | null;
  removed_task_id: string | null;
}

export interface CompanyTaskPresetsPayload {
  company_id: string | null;
  owner: string | null;
  presets: string[];
}

export interface CompanyTaskBackup {
  format: 'snxwboard-company-tasks';
  version: 1;
  exported_at: string;
  companies: Company[];
  people: string[];
  tasks: CompanyTask[];
  updates: CompanyTaskUpdate[];
}

export interface CompanyTasksApi {
  getCompanyTasks(): Promise<CompanyTaskBoard>;
  createCompanyTask(fields: CompanyTaskFields): Promise<CompanyTask>;
  updateCompanyTask(id: string, patch: Partial<CompanyTaskFields>, update?: string): Promise<CompanyTaskChange>;
  deleteCompanyTask(id: string): Promise<void>;
  restoreCompanyTask(id: string): Promise<CompanyTask>;
  getCompanyTaskUpdates(id: string): Promise<CompanyTaskUpdate[]>;
  addCompanyTaskUpdate(id: string, body: string): Promise<CompanyTask>;
  recordTestResult(id: string, passed: boolean, note: string): Promise<CompanyTaskChange>;
  addCompliancePresets(payload: CompanyTaskPresetsPayload): Promise<{ added: number; skipped: number }>;
  createCompany(name: string): Promise<void>;
  deleteCompany(id: string): Promise<void>;
  createTaskPerson(name: string): Promise<void>;
  deleteTaskPerson(name: string): Promise<void>;
  exportCompanyTasks(): Promise<CompanyTaskBackup>;
  importCompanyTasks(backup: Partial<CompanyTaskBackup>): Promise<void>;
}

export type AttentionFilter = 'overdue' | 'soon' | 'testing' | 'blocked' | 'review';

export interface TaskFilters {
  companyId: string;
  owner: string;
  category: string;
  query: string;
  attention: AttentionFilter | '';
}

export const BLANK_TASK: CompanyTaskFields = {
  title: '',
  company_id: null,
  category: 'Other',
  kind: 'work',
  link: '',
  owner: null,
  stage: 'todo',
  priority: 'normal',
  due_date: null,
  repeat_rule: 'none',
  note: '',
  proof: '',
  steps: [],
};

export const EMPTY_FILTERS: TaskFilters = { companyId: '', owner: '', category: '', query: '', attention: '' };

export function localToday(now = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${String(now.getDate()).padStart(2, '0')}`;
}

export const isOpen = (task: CompanyTask) => task.stage !== 'done';
export const isOverdue = (task: CompanyTask, today: string) =>
  isOpen(task) && task.due_date !== null && task.due_date < today;
const isDueSoon = (task: CompanyTask, today: string) =>
  isOpen(task) && task.due_date !== null && task.due_date >= today && dayDiff(today, task.due_date) <= 10;

export const ATTENTION: Record<
  AttentionFilter,
  { label: string; match: (task: CompanyTask, today: string) => boolean }
> = {
  overdue: { label: 'Overdue', match: isOverdue },
  soon: { label: 'Due in 10 days', match: isDueSoon },
  testing: { label: 'To test', match: (task) => task.kind === 'test' && isOpen(task) },
  blocked: { label: 'Blocked', match: (task) => task.stage === 'blocked' },
  review: { label: 'In CEO review', match: (task) => task.stage === 'review' },
};

export function companyName(id: string | null, companies: Company[]): string {
  if (id === null) return 'Group-wide';
  return companies.find((company) => company.id === id)?.name ?? 'Unknown company';
}

export const stageLabel = (stage: TaskStage) => STAGES.find((item) => item.id === stage)?.label ?? stage;
const priorityRank = (priority: TaskPriority) => PRIORITIES.findIndex((item) => item.id === priority);

export function formatDue(date: string, today = localToday()): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(date.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }),
    timeZone: 'UTC',
  });
}

export function relativeDue(date: string, today: string): string {
  const days = dayDiff(today, date);
  if (days < 0) return `${-days} ${days === -1 ? 'day' : 'days'} overdue`;
  if (days === 0) return 'Today';
  return days === 1 ? 'Tomorrow' : `in ${days} days`;
}

export function filterTasks(
  board: CompanyTaskBoard,
  filters: TaskFilters,
  today: string,
): { base: CompanyTask[]; inCompany: CompanyTask[]; shown: CompanyTask[] } {
  const query = filters.query.trim().toLowerCase();
  const base = board.tasks.filter(
    (task) =>
      (!filters.owner || (filters.owner === UNASSIGNED ? !task.owner : task.owner === filters.owner)) &&
      (!filters.category || task.category === filters.category) &&
      (!query ||
        [task.title, task.note, task.proof, task.last_update, companyName(task.company_id, board.companies), task.category]
          .join(' ')
          .toLowerCase()
          .includes(query)),
  );
  const inCompany = base.filter(
    (task) => !filters.companyId || (task.company_id ?? GROUP_WIDE) === filters.companyId,
  );
  const attention = filters.attention;
  const shown = inCompany
    .filter((task) => !attention || ATTENTION[attention].match(task, today))
    .sort(
      (a, b) =>
        (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999') ||
        priorityRank(a.priority) - priorityRank(b.priority) ||
        a.title.localeCompare(b.title),
    );
  return { base, inCompany, shown };
}

export interface TaskGroup {
  id: string;
  label: string;
  collapsed: boolean;
  tasks: CompanyTask[];
}

export function groupTasks(tasks: CompanyTask[], today: string): TaskGroup[] {
  const groups: TaskGroup[] = [
    { id: 'overdue', label: 'Overdue', collapsed: false, tasks: [] },
    { id: 'soon', label: 'Due in the next 10 days', collapsed: false, tasks: [] },
    { id: 'urgent', label: 'High priority, no date set', collapsed: false, tasks: [] },
    { id: 'other', label: 'Other open tasks', collapsed: false, tasks: [] },
    { id: 'later', label: 'Later', collapsed: true, tasks: [] },
    { id: 'done', label: 'Done', collapsed: true, tasks: [] },
  ];
  const groupFor = (task: CompanyTask): string => {
    if (!isOpen(task)) return 'done';
    if (isOverdue(task, today)) return 'overdue';
    if (isDueSoon(task, today)) return 'soon';
    if (!task.due_date) return task.priority === 'high' ? 'urgent' : 'other';
    return dayDiff(today, task.due_date) > 45 ? 'later' : 'other';
  };
  for (const task of tasks) groups.find((group) => group.id === groupFor(task))?.tasks.push(task);
  groups[5]?.tasks.sort((a, b) => (b.done_at ?? '').localeCompare(a.done_at ?? ''));
  return groups.filter((group) => group.tasks.length > 0);
}

export interface CalendarEntry {
  date: string;
  task: CompanyTask;
  projected: boolean;
}

export function monthEntries(tasks: CompanyTask[], allTasks: CompanyTask[], month: string): CalendarEntry[] {
  const start = `${month}-01`;
  const end = `${month}-31`;
  const ids = new Set(allTasks.map((task) => task.id));
  const entries: CalendarEntry[] = [];
  for (const task of tasks) {
    if (!task.due_date) continue;
    if (task.due_date >= start && task.due_date <= end) entries.push({ date: task.due_date, task, projected: false });
    if (!isOpen(task)) continue;
    let date = nextDueDate(task.due_date, task.repeat_rule, task.due_day);
    for (let step = 0; date && date <= end && step < 600; step += 1) {
      if (date >= start && !ids.has(`${task.id.split('~')[0]}~${date}`)) entries.push({ date, task, projected: true });
      date = nextDueDate(date, task.repeat_rule, task.due_day);
    }
  }
  return entries.sort((a, b) => a.date.localeCompare(b.date));
}

export function shiftMonth(month: string, offset: number): string {
  const [year, value] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(year, value - 1 + offset, 1)).toISOString().slice(0, 7);
}

export function monthGrid(month: string): { leading: number; days: string[] } {
  const first = `${month}-01`;
  const leading = (new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7;
  const days: string[] = [];
  for (let date = first; date.startsWith(month); date = addDays(date, 1)) days.push(date);
  return { leading, days };
}

export interface MyWork {
  todo: CompanyTask[];
  testing: CompanyTask[];
  waiting: CompanyTask[];
  done: CompanyTask[];
}

export function splitMyWork(tasks: CompanyTask[]): MyWork {
  const byDue = (a: CompanyTask, b: CompanyTask) =>
    (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999') ||
    priorityRank(a.priority) - priorityRank(b.priority) ||
    a.title.localeCompare(b.title);
  const open = tasks.filter(isOpen).sort(byDue);
  const waiting = open.filter((task) => task.stage === 'blocked' || task.stage === 'review');
  const active = open.filter((task) => !waiting.includes(task));
  return {
    todo: active.filter((task) => task.kind === 'work'),
    testing: active.filter((task) => task.kind === 'test'),
    waiting,
    done: tasks
      .filter((task) => !isOpen(task))
      .sort((a, b) => (b.done_at ?? '').localeCompare(a.done_at ?? '')),
  };
}

const SHARE_LIMIT = 30;

export function buildShareText(tasks: CompanyTask[], companies: Company[], today: string, owner = ''): string | null {
  const lines = [`*Task list, ${formatDue(today, today)}*`];
  if (owner && owner !== UNASSIGNED) lines.push(owner);
  const groups = groupTasks(tasks.filter(isOpen), today).filter((group) => !group.collapsed);
  let count = 0;
  for (const group of groups) {
    const rows = group.tasks.slice(0, SHARE_LIMIT - count);
    if (rows.length === 0) break;
    lines.push('', `*${group.label}*`);
    for (const task of rows) {
      const due = task.due_date ? `, ${formatDue(task.due_date, today)}` : '';
      const person = !owner && task.owner ? ` ${task.owner}` : '';
      lines.push(`• ${task.title} (${companyName(task.company_id, companies)})${due} [${stageLabel(task.stage)}]${person}`);
    }
    count += rows.length;
  }
  if (count === 0) return null;
  const left = groups.reduce((sum, group) => sum + group.tasks.length, 0) - count;
  if (left > 0) lines.push('', `and ${left} more`);
  return lines.join('\n');
}

function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function buildCsv(tasks: CompanyTask[], companies: Company[]): string {
  const header = ['Company', 'Task', 'Type', 'Category', 'Owner', 'Stage', 'Priority', 'Due date', 'Repeats', 'Steps done', 'Last update', 'Link', 'Proof', 'Notes'];
  const rows = tasks.map((task) => [
    companyName(task.company_id, companies),
    task.title,
    KINDS.find((item) => item.id === task.kind)?.label ?? '',
    task.category,
    task.owner ?? '',
    stageLabel(task.stage),
    PRIORITIES.find((item) => item.id === task.priority)?.label ?? '',
    task.due_date ?? '',
    task.repeat_rule === 'none' ? '' : REPEAT_LABELS[task.repeat_rule],
    task.steps.length > 0 ? `${task.steps.filter((step) => step.done).length} of ${task.steps.length}` : '',
    task.last_update ?? '',
    task.link,
    task.proof,
    task.note,
  ]);
  return `\ufeff${[header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n')}`;
}

export function parseBackup(text: string): CompanyTaskBackup | null {
  try {
    const parsed = JSON.parse(text) as Partial<CompanyTaskBackup> | null;
    const valid =
      parsed?.format === 'snxwboard-company-tasks' &&
      [parsed.companies, parsed.people, parsed.tasks, parsed.updates].every(Array.isArray);
    return valid ? (parsed as CompanyTaskBackup) : null;
  } catch {
    return null;
  }
}

export function splitBackup(backup: CompanyTaskBackup, size = 100): Partial<CompanyTaskBackup>[] {
  const chunk = <T,>(items: T[]): T[][] =>
    Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
  return [
    { companies: backup.companies, people: backup.people },
    ...chunk(backup.tasks).map((tasks) => ({ tasks })),
    ...chunk(backup.updates).map((updates) => ({ updates })),
  ];
}
