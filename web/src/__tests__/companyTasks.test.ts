import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BLANK_TASK,
  buildCsv,
  buildShareText,
  EMPTY_FILTERS,
  filterTasks,
  groupTasks,
  monthEntries,
  parseBackup,
  splitBackup,
  splitMyWork,
  type CompanyTask,
} from '../lib/companyTasks';
import { createDemoCompanyTasks } from './fixtures/demoCompanyTasks';
import { buildSignInUrl, isTeamPath, readInviteCode } from '../lib/team';

const TODAY = '2026-12-23';

function task(id: string, extra: Partial<CompanyTask> = {}): CompanyTask {
  return {
    ...BLANK_TASK,
    id,
    title: id,
    due_day: extra.due_date ? Number(extra.due_date.slice(8)) : null,
    last_update: null,
    last_update_by: null,
    last_update_at: null,
    done_at: null,
    created_at: '',
    updated_at: '',
    ...extra,
  };
}

describe('company tasks', () => {
  it('uses the same date rules as the server', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    expect(read('../lib/recurrence.ts')).toBe(read('../../../edge/src/recurrence.ts'));
  });

  it('groups by urgency', () => {
    const groups = groupTasks(
      [
        task('late', { due_date: '2026-12-22' }),
        task('today', { due_date: TODAY }),
        task('urgent', { priority: 'high' }),
        task('plain'),
        task('far', { due_date: '2027-06-01' }),
        task('late-but-done', { due_date: '2026-12-01', stage: 'done' }),
      ],
      TODAY,
    );
    expect(groups.map((group) => [group.id, group.tasks.map((item) => item.id)])).toEqual([
      ['overdue', ['late']],
      ['soon', ['today']],
      ['urgent', ['urgent']],
      ['other', ['plain']],
      ['later', ['far']],
      ['done', ['late-but-done']],
    ]);
  });

  it('filters by company, person and attention together', () => {
    const board = {
      companies: [{ id: 'co', name: 'Example Store', full_name: null }],
      people: ['Asha'],
      tasks: [
        task('a', { company_id: 'co', owner: 'Asha', kind: 'test' }),
        task('b', { company_id: 'co' }),
        task('c', { owner: 'Asha' }),
      ],
    };
    const ids = (patch: object) => filterTasks(board, { ...EMPTY_FILTERS, ...patch }, TODAY).shown.map((item) => item.id);
    expect(ids({ companyId: 'co' })).toEqual(['a', 'b']);
    expect(ids({ companyId: 'all' })).toEqual(['c']);
    expect(ids({ owner: '-' })).toEqual(['b']);
    expect(ids({ attention: 'testing', owner: 'Asha' })).toEqual(['a']);
    expect(ids({ query: 'example' })).toEqual(['a', 'b']);
  });

  it('splits one person\'s work into to do, to test, waiting and done', () => {
    const work = splitMyWork([
      task('work', { stage: 'doing' }),
      task('test', { kind: 'test' }),
      task('stuck', { stage: 'blocked' }),
      task('failed-test', { kind: 'test', stage: 'blocked' }),
      task('old', { stage: 'done', done_at: '2026-12-01' }),
      task('new', { stage: 'done', done_at: '2026-12-20' }),
    ]);
    const ids = Object.fromEntries(Object.entries(work).map(([key, items]) => [key, items.map((item: CompanyTask) => item.id)]));
    expect(ids).toEqual({ todo: ['work'], testing: ['test'], waiting: ['failed-test', 'stuck'], done: ['new', 'old'] });
  });

  it('shows expected repeats in the calendar without doubling a created one', () => {
    const current = task('t', { due_date: '2026-12-31', repeat_rule: 'monthly' });
    expect(monthEntries([current], [current], '2027-02').map((entry) => [entry.date, entry.projected])).toEqual([
      ['2027-02-28', true],
    ]);
    const next = task('t~2027-01-31', { due_date: '2027-01-31', stage: 'done' });
    expect(monthEntries([current, next], [current, next], '2027-01')).toHaveLength(1);
  });

  it('writes a WhatsApp list and a CSV that cannot run formulas', () => {
    const tasks = [task('=SUM(A1)', { owner: 'Asha', due_date: TODAY }), task('closed', { stage: 'done' })];
    expect(buildShareText(tasks, [], TODAY)).toContain('• =SUM(A1) (Group-wide), 23 Dec [To do] Asha');
    expect(buildShareText([tasks[1]!], [], TODAY)).toBeNull();
    expect(buildCsv(tasks, [])).toContain(`"'=SUM(A1)"`);
  });

  it('reads back its own backup and rejects other files', async () => {
    const backup = await createDemoCompanyTasks().exportCompanyTasks();
    expect(parseBackup(JSON.stringify(backup))).toEqual(backup);
    expect(splitBackup(backup, 3).flatMap((part) => part.tasks ?? [])).toEqual(backup.tasks);
    expect(parseBackup('{"format":"other"}')).toBeNull();
    expect(parseBackup('not json')).toBeNull();
  });

  it('creates the next task in Demo Mode and removes it on undo', async () => {
    const api = createDemoCompanyTasks();
    const { tasks } = await api.getCompanyTasks();
    const repeating = tasks.find((item) => item.repeat_rule === 'monthly')!;
    const { next_task } = await api.updateCompanyTask(repeating.id, { stage: 'done' });
    expect(next_task?.steps.every((step) => !step.done)).toBe(true);
    const undone = await api.updateCompanyTask(repeating.id, { stage: 'todo' });
    expect(undone.removed_task_id).toBe(next_task?.id);
  });
});

describe('sign-in links', () => {
  it('keeps the code in the hash, which browsers do not send to servers', () => {
    const url = new URL(buildSignInUrl('https://board.example.com', 'a+b/c'));
    expect(isTeamPath(url.pathname)).toBe(true);
    expect(url.search).toBe('');
    expect(readInviteCode(url.hash)).toBe('a+b/c');
    expect(readInviteCode('')).toBeNull();
    expect(isTeamPath('/teams')).toBe(false);
  });
});
