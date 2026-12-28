import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getApiErrorMessage, type SnxwBoardClient } from './api';
import {
  formatDue,
  splitBackup,
  stageLabel,
  type CompanyTask,
  type CompanyTaskBackup,
  type CompanyTaskBoard,
  type CompanyTaskFields,
  type CompanyTaskPresetsPayload,
  type CompanyTasksApi,
} from './companyTasks';

const EMPTY_BOARD: CompanyTaskBoard = { tasks: [], companies: [], people: [] };
const REFRESH_DELAY_MS = 250;

export type ShowToast = (text: string, undo?: () => void) => void;

interface Options {
  client: SnxwBoardClient | null;
  enabled: boolean;
  connected: boolean;
  ownerHandle: string;
  showToast: ShowToast;
}

export type LoadState = 'loading' | 'ready' | 'error';

export function useCompanyTasks({ client, enabled, connected, ownerHandle, showToast }: Options) {
  const api = useMemo<CompanyTasksApi | null>(() => client, [client]);
  void ownerHandle;
  const [board, setBoard] = useState<CompanyTaskBoard>(EMPTY_BOARD);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [revision, setRevision] = useState(0);
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const refresh = useCallback(async () => {
    if (!api) {
      setBoard(EMPTY_BOARD);
      setLoadState('ready');
      return;
    }
    const current = (request.current += 1);
    try {
      const next = await api.getCompanyTasks();
      if (current !== request.current || !Array.isArray(next?.tasks)) return;
      setBoard(next);
      setLoadState('ready');
      setRevision((value) => value + 1);
    } catch {
      if (current === request.current) setLoadState((state) => (state === 'ready' ? state : 'error'));
    }
  }, [api]);

  useEffect(() => {
    setBoard(EMPTY_BOARD);
    setLoadState('loading');
  }, [api]);

  useEffect(() => {
    if (enabled) void refresh();
    return () => {
      request.current += 1;
      clearTimeout(timer.current);
    };
  }, [enabled, connected, refresh]);

  const onRemoteChange = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void refresh(), REFRESH_DELAY_MS);
  }, [refresh]);

  const actions = useMemo(() => {
    const requireApi = (): CompanyTasksApi => {
      if (!api) throw new Error('Connect to your board first.');
      return api;
    };
    const attempt = async <T,>(run: () => Promise<T>, failure: string): Promise<T | null> => {
      try {
        const result = await run();
        await refresh();
        return result;
      } catch (error) {
        const reason = getApiErrorMessage(error) ?? (client || !(error instanceof Error) ? null : error.message);
        showToast(reason ?? failure);
        return null;
      }
    };
    const save = (id: string, patch: Partial<CompanyTaskFields>, message?: string) =>
      attempt(() => requireApi().updateCompanyTask(id, patch, message), 'The task was not saved. Please try again.');
    const replaceTask = (task: CompanyTask) =>
      setBoard((prev) => ({ ...prev, tasks: prev.tasks.map((item) => (item.id === task.id ? task : item)) }));

    return {
      create: async (fields: CompanyTaskFields): Promise<boolean> => {
        const created = await attempt(() => requireApi().createCompanyTask(fields), 'The task was not added.');
        if (created) showToast('Task added.');
        return created !== null;
      },
      update: async (task: CompanyTask, patch: Partial<CompanyTaskFields>, message?: string): Promise<boolean> => {
        replaceTask({ ...task, ...patch });
        const change = await save(task.id, patch, message);
        if (!change) {
          replaceTask(task);
          return false;
        }
        if (patch.stage !== undefined && patch.stage !== task.stage) {
          const text =
            patch.stage !== 'done'
              ? `Stage: ${stageLabel(patch.stage)}`
              : change.next_task?.due_date
                ? `Done. Next one created for ${formatDue(change.next_task.due_date)}.`
                : 'Marked as done.';
          showToast(text, () => void save(task.id, { stage: task.stage }));
        }
        return true;
      },
      recordTest: async (task: CompanyTask, passed: boolean, note = ''): Promise<boolean> => {
        const change = await attempt(
          () => requireApi().recordTestResult(task.id, passed, note),
          'The result was not saved. Please try again.',
        );
        if (change) {
          showToast(passed ? 'Marked as passed.' : 'Problem reported.', () =>
            void save(task.id, { stage: task.stage }),
          );
        }
        return change !== null;
      },
      reportStuck: async (task: CompanyTask, note: string, patch: Partial<CompanyTaskFields> = {}): Promise<boolean> => {
        const saved = await attempt(async () => {
          await requireApi().updateCompanyTask(task.id, { ...patch, stage: 'blocked' }, `Stuck: ${note}`);
          return true;
        }, 'Your message was not sent. Please try again.');
        if (saved) showToast('Your team can now see that you need help.');
        return saved !== null;
      },
      remove: async (task: CompanyTask): Promise<boolean> => {
        const removed = await attempt(async () => {
          await requireApi().deleteCompanyTask(task.id);
          return true;
        }, 'The task was not deleted.');
        if (removed) {
          showToast('Task deleted.', () =>
            void attempt(() => requireApi().restoreCompanyTask(task.id), 'The task was not restored.'),
          );
        }
        return removed !== null;
      },
      getUpdates: (id: string) => (api ? api.getCompanyTaskUpdates(id) : Promise.resolve([])),
      postUpdate: async (id: string, body: string): Promise<boolean> =>
        (await attempt(() => requireApi().addCompanyTaskUpdate(id, body), 'The update was not posted.')) !== null,
      addPresets: async (payload: CompanyTaskPresetsPayload): Promise<boolean> => {
        const result = await attempt(() => requireApi().addCompliancePresets(payload), 'The tasks were not added.');
        if (!result) return false;
        const skipped = result.skipped > 0 ? ` ${result.skipped} already on the board.` : '';
        showToast(`${result.added} added.${skipped}`);
        return true;
      },
      addCompany: async (name: string) =>
        (await attempt(async () => {
          await requireApi().createCompany(name);
          return true;
        }, 'The company was not added.')) !== null,
      removeCompany: async (id: string) =>
        void (await attempt(() => requireApi().deleteCompany(id), 'The company was not removed.')),
      addPerson: async (name: string) =>
        (await attempt(async () => {
          await requireApi().createTaskPerson(name);
          return true;
        }, 'The person was not added.')) !== null,
      removePerson: async (name: string) =>
        void (await attempt(() => requireApi().deleteTaskPerson(name), 'The person was not removed.')),
      exportBackup: () => attempt(() => requireApi().exportCompanyTasks(), 'The backup could not be created.'),
      restoreBackup: async (backup: CompanyTaskBackup) => {
        const restored = await attempt(async () => {
          for (const part of splitBackup(backup)) await requireApi().importCompanyTasks(part);
          return true;
        }, 'The backup was not fully restored. It is safe to try again.');
        if (restored) showToast('Backup restored.');
      },
    };
  }, [api, client, refresh, showToast]);

  return { board, loadState, revision, refresh, onRemoteChange, actions };
}

export type CompanyTasksState = ReturnType<typeof useCompanyTasks>;
export type CompanyTaskActions = CompanyTasksState['actions'];
