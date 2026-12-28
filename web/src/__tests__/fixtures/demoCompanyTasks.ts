import {
  BLANK_TASK,
  localToday,
  stageLabel,
  type Company,
  type CompanyTask,
  type CompanyTaskBackup,
  type CompanyTaskBoard,
  type CompanyTaskChange,
  type CompanyTaskFields,
  type CompanyTaskPresetsPayload,
  type CompanyTasksApi,
  type CompanyTaskUpdate,
} from '../../lib/companyTasks';
import { addDays, COMPLIANCE_NOTE, COMPLIANCE_PRESETS, nextDueDate, todayInIndia } from '../../lib/recurrence';

const dayOf = (date: string | null) => (date ? Number(date.slice(8)) : null);

export function createDemoCompanyTasks(actor = '@owner'): CompanyTasksApi {
  let sequence = 0;
  const nextId = (prefix: string) => `${prefix}_demo_${(sequence += 1)}`;

  const build = (fields: Partial<CompanyTaskFields>, id = nextId('task')): CompanyTask => {
    const now = new Date().toISOString();
    const merged = { ...BLANK_TASK, ...fields };
    return {
      ...merged,
      id,
      due_day: dayOf(merged.due_date),
      last_update: null,
      last_update_by: null,
      last_update_at: null,
      done_at: merged.stage === 'done' ? now : null,
      created_at: now,
      updated_at: now,
    };
  };

  const inDays = (days: number) => addDays(localToday(), days);
  let companies: Company[] = [
    { id: 'co_demo_store', name: 'Example Store', full_name: 'Example Store Pvt. Ltd.' },
    { id: 'co_demo_studio', name: 'Example Studio', full_name: 'Example Studio LLP' },
  ];
  let people = ['Asha', 'Bharat', 'CA / CS'];
  let updates: CompanyTaskUpdate[] = [];
  let tasks: CompanyTask[] = [
    build({ title: 'Reply to the address notice', company_id: 'co_demo_store', category: 'Notice', owner: 'Asha', priority: 'high', due_date: inDays(-2) }),
    build({
      title: 'GSTR-3B (monthly)',
      company_id: 'co_demo_store',
      category: 'Compliance',
      owner: 'CA / CS',
      due_date: inDays(5),
      repeat_rule: 'monthly',
      steps: [
        { text: 'Match purchase invoices', done: true },
        { text: 'File the return', done: false },
      ],
    }),
    build({ title: 'Open a current account', company_id: 'co_demo_studio', category: 'Banking', owner: 'Bharat', stage: 'blocked' }),
    build({ title: 'Approve the leave policy', category: 'HR', owner: 'Asha', stage: 'review', due_date: inDays(9) }),
    build({ title: 'Renew the trademark', company_id: 'co_demo_studio', category: 'Registration', owner: 'Bharat', stage: 'doing', due_date: inDays(24) }),
    build({
      title: 'Test the new checkout',
      company_id: 'co_demo_store',
      category: 'Digital',
      kind: 'test',
      link: 'https://example.com/checkout',
      owner: 'Asha',
      due_date: inDays(1),
      note: 'Buy one item with a test card and check that the receipt arrives.',
    }),
    build({ title: 'Set up the shop listing', company_id: 'co_demo_store', category: 'Digital', owner: 'Bharat', stage: 'done', due_date: inDays(-6) }),
  ];
  const deleted = new Map<string, CompanyTask>();
  const spawned = new Map<string, string>();

  const find = (id: string): CompanyTask => {
    const task = tasks.find((item) => item.id === id);
    if (!task) throw new Error('Task not found');
    return task;
  };
  const replace = (task: CompanyTask) => {
    tasks = tasks.map((item) => (item.id === task.id ? task : item));
  };
  const log = (taskId: string, body: string) => {
    updates = [{ id: nextId('upd'), task_id: taskId, actor, body, created_at: new Date().toISOString() }, ...updates];
  };
  const nextFor = (task: CompanyTask) => {
    const due = task.due_date ? nextDueDate(task.due_date, task.repeat_rule, task.due_day) : null;
    return due ? { due, id: `${task.id.split('~')[0]}~${due}` } : null;
  };

  const updateTask = async (id: string, patch: Partial<CompanyTaskFields>, update?: string): Promise<CompanyTaskChange> => {
    const current = find(id);
    const now = new Date().toISOString();
    const task: CompanyTask = { ...current, ...patch, updated_at: now };
    if (patch.due_date !== undefined) task.due_day = dayOf(patch.due_date);
    let created: CompanyTask | null = null;
    let removed: string | null = null;
    if (task.stage !== current.stage) {
      task.done_at = task.stage === 'done' ? now : null;
      log(id, `Stage: ${stageLabel(current.stage)} → ${stageLabel(task.stage)}`);
      const next = task.stage === 'done' ? nextFor(task) : null;
      if (next && !tasks.some((item) => item.id === next.id)) {
        created = {
          ...build({ ...task, stage: 'todo', due_date: next.due, proof: '', steps: task.steps.map((step) => ({ ...step, done: false })) }, next.id),
          due_day: task.due_day,
        };
        tasks = [...tasks, created];
        spawned.set(id, created.id);
      } else if (current.stage === 'done') {
        const untouched = tasks.find(
          (item) => item.id === spawned.get(id) && item.stage === 'todo' && item.updated_at === item.created_at,
        );
        removed = untouched?.id ?? null;
        tasks = tasks.filter((item) => item.id !== removed);
      }
    }
    if (task.owner !== current.owner) log(id, `Assigned to: ${task.owner ?? 'Unassigned'}`);
    replace(task);
    if (update) return { task: await addUpdate(id, update), next_task: created, removed_task_id: removed };
    return { task, next_task: created, removed_task_id: removed };
  };

  const addUpdate = async (id: string, body: string): Promise<CompanyTask> => {
    const now = new Date().toISOString();
    const task = { ...find(id), last_update: body.slice(0, 160), last_update_by: actor, last_update_at: now, updated_at: now };
    replace(task);
    log(id, body);
    return task;
  };

  return {
    getCompanyTasks: async (): Promise<CompanyTaskBoard> => ({ tasks, companies, people }),
    createCompanyTask: async (fields) => {
      const task = build(fields);
      tasks = [...tasks, task];
      return task;
    },
    updateCompanyTask: updateTask,
    deleteCompanyTask: async (id) => {
      deleted.set(id, find(id));
      tasks = tasks.filter((item) => item.id !== id);
    },
    restoreCompanyTask: async (id) => {
      const task = deleted.get(id);
      if (!task) throw new Error('Task not found');
      deleted.delete(id);
      tasks = [...tasks, task];
      return task;
    },
    getCompanyTaskUpdates: async (id) => updates.filter((update) => update.task_id === id),
    addCompanyTaskUpdate: addUpdate,
    recordTestResult: (id, passed, note) =>
      updateTask(id, { stage: passed ? 'done' : 'blocked' }, `Test ${passed ? 'passed' : 'failed'}${note ? `: ${note}` : ''}`),
    addCompliancePresets: async (payload: CompanyTaskPresetsPayload) => {
      const wanted = COMPLIANCE_PRESETS.filter((preset) => payload.presets.includes(preset.key));
      const fresh = wanted.filter(
        (preset) =>
          !tasks.some((task) => task.company_id === payload.company_id && task.stage !== 'done' && task.title === preset.label),
      );
      tasks = [
        ...tasks,
        ...fresh.map((preset) =>
          build({
            title: preset.label,
            company_id: payload.company_id,
            owner: payload.owner,
            category: 'Compliance',
            due_date: preset.first(todayInIndia()),
            repeat_rule: preset.rule,
            note: COMPLIANCE_NOTE,
          }),
        ),
      ];
      return { added: fresh.length, skipped: wanted.length - fresh.length };
    },
    createCompany: async (name) => {
      companies = [...companies, { id: nextId('co'), name, full_name: null }];
    },
    deleteCompany: async (id) => {
      if (tasks.some((task) => task.company_id === id)) throw new Error("Move or delete this company's tasks first");
      companies = companies.filter((company) => company.id !== id);
    },
    createTaskPerson: async (name) => {
      if (!people.includes(name)) people = [...people, name];
    },
    deleteTaskPerson: async (name) => {
      people = people.filter((person) => person !== name);
    },
    exportCompanyTasks: async (): Promise<CompanyTaskBackup> => ({
      format: 'snxwboard-company-tasks',
      version: 1,
      exported_at: new Date().toISOString(),
      companies,
      people,
      tasks,
      updates,
    }),
    importCompanyTasks: async (backup) => {
      const merge = <T extends { id: string }>(current: T[], incoming: T[] = []) => {
        const byId = new Map(current.map((item) => [item.id, item]));
        for (const item of incoming) if (!byId.has(item.id)) byId.set(item.id, item);
        return [...byId.values()];
      };
      companies = merge(companies, backup.companies);
      tasks = merge(tasks, backup.tasks);
      updates = merge(updates, backup.updates);
      people = [...new Set([...people, ...(backup.people ?? [])])];
    },
  };
}
