import { useState } from 'react';
import { Check, ExternalLink, X } from 'lucide-react';
import {
  companyName,
  formatDue,
  isOpen,
  isOverdue,
  localToday,
  relativeDue,
  splitMyWork,
  type Company,
  type CompanyTask,
} from '../lib/companyTasks';
import { SAFE_LINK_REL, sanitizeExternalUrl } from '../lib/security';
import type { CompanyTasksState } from '../lib/useCompanyTasks';
import { SafeText } from './SafeText';

const BUTTON = 'min-h-12 flex-1 rounded-xl border px-2 py-2.5 text-base font-semibold whitespace-nowrap disabled:opacity-60';
const DONE_LIMIT = 30;

export interface MyWorkViewProps {
  person: string;
  state: CompanyTasksState;
}

export function MyWorkView({ person, state }: MyWorkViewProps) {
  const { board, loadState, actions } = state;
  const today = localToday();
  const work = splitMyWork(board.tasks);
  const sections = [
    { id: 'todo', label: 'To do', empty: 'Nothing to do right now.', tasks: work.todo },
    { id: 'testing', label: 'To test', empty: 'Nothing to test right now.', tasks: work.testing },
    { id: 'waiting', label: 'Waiting for the team', empty: '', tasks: work.waiting },
    { id: 'done', label: 'Done', empty: 'Finished work will show here.', tasks: work.done.slice(0, DONE_LIMIT) },
  ];

  if (loadState !== 'ready') {
    return (
      <div role="status" className="text-ink-secondary py-16 text-center text-base">
        {loadState === 'loading' ? 'Loading your work…' : 'Your work could not be loaded. Check your internet connection.'}
        {loadState === 'error' && (
          <button type="button" onClick={() => void state.refresh()} className="btn-secondary mx-auto mt-4 block rounded-xl px-6 py-3 font-semibold">
            Try again
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-2xl space-y-7">
      <div>
        <h1 className="text-ink text-2xl font-semibold">Hello {person}</h1>
        <div className="mt-4 grid grid-cols-3 gap-2">
          {[
            { label: 'To do', count: work.todo.length },
            { label: 'To test', count: work.testing.length },
            { label: 'Done', count: work.done.length },
          ].map((item) => (
            <div key={item.label} className="surface-panel rounded-2xl border px-3 py-3 text-center">
              <span className="text-ink block text-2xl font-semibold tabular-nums">{item.count}</span>
              <span className="text-ink-secondary block text-sm">{item.label}</span>
            </div>
          ))}
        </div>
      </div>

      {sections
        .filter((section) => section.empty || section.tasks.length > 0)
        .map((section) => (
          <section key={section.id} aria-label={section.label}>
            <h2 className="text-ink mb-2 text-lg font-semibold">{section.label}</h2>
            {section.tasks.length === 0 ? (
              <p className="text-ink-muted text-base">{section.empty}</p>
            ) : (
              <ul className="space-y-3">
                {section.tasks.map((task) => (
                  <WorkCard key={task.id} task={task} today={today} companies={board.companies} actions={actions} />
                ))}
              </ul>
            )}
          </section>
        ))}
    </div>
  );
}

interface WorkCardProps {
  task: CompanyTask;
  today: string;
  companies: Company[];
  actions: CompanyTasksState['actions'];
}

function WorkCard({ task, today, companies, actions }: WorkCardProps) {
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState('');
  const [proofDraft, setProofDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isTest = task.kind === 'test';
  const open = isOpen(task);
  const link = sanitizeExternalUrl(task.link);
  const proof = proofDraft ?? task.proof;
  const proofPatch = proof.trim() === task.proof ? {} : { proof: proof.trim() };
  const proofChanged = 'proof' in proofPatch;
  const wantsProof = !isTest && (task.category === 'Compliance' || task.stage === 'doing' || proof !== '');

  const run = async (action: () => Promise<boolean>) => {
    setBusy(true);
    const ok = await action();
    setBusy(false);
    return ok;
  };

  const send = async () => {
    const text = note.trim();
    if (!text) return;
    const ok = await run(() => (isTest ? actions.recordTest(task, false, text) : actions.reportStuck(task, text, proofPatch)));
    if (ok) {
      setAsking(false);
      setNote('');
    }
  };

  if (!open) {
    return (
      <li className="surface-panel flex items-start gap-3 rounded-2xl border px-4 py-3">
        <Check className="mt-1 h-5 w-5 shrink-0 text-[var(--sig-shipped-fg)]" />
        <div className="min-w-0 flex-1">
          <p className="text-ink text-base break-words">{task.title}</p>
          <p className="text-ink-muted text-sm">
            {[
              task.company_id && companyName(task.company_id, companies),
              task.done_at && formatDue(localToday(new Date(task.done_at)), today),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {task.proof && (
            <p className="text-ink-secondary text-sm break-words">
              <SafeText text={task.proof} />
            </p>
          )}
        </div>
      </li>
    );
  }

  return (
    <li className="surface-panel space-y-3 rounded-2xl border p-4">
      <div>
        <h3 className="text-ink text-lg font-semibold break-words">{task.title}</h3>
        <p className="text-ink-muted mt-0.5 flex flex-wrap gap-x-2 text-sm">
          {task.company_id && <span>{companyName(task.company_id, companies)}</span>}
          {task.due_date && (
            <span className={isOverdue(task, today) ? 'font-semibold text-[var(--sig-failed-fg)]' : ''}>
              {formatDue(task.due_date, today)} ({relativeDue(task.due_date, today)})
            </span>
          )}
          {task.stage === 'doing' && <span className="signal-running rounded-full border px-2">Started</span>}
          {task.stage === 'blocked' && <span className="signal-failed rounded-full border px-2">Needs help</span>}
          {task.stage === 'review' && <span className="signal-needs-you rounded-full border px-2">Being checked</span>}
        </p>
      </div>

      {task.note && (
        <p className="text-ink-secondary text-base break-words whitespace-pre-wrap">
          <SafeText text={task.note} />
        </p>
      )}
      {task.last_update && (
        <p className="surface-muted text-ink-secondary rounded-xl border px-3 py-2 text-sm break-words">{task.last_update}</p>
      )}

      {task.steps.length > 0 && (
        <ul className="space-y-1">
          {task.steps.map((step, index) => (
            <li key={`${index}-${step.text}`}>
              <label className="flex min-h-11 items-center gap-3 text-base">
                <input
                  type="checkbox"
                  checked={step.done}
                  disabled={busy}
                  onChange={(e) =>
                    void run(() =>
                      actions.update(task, {
                        steps: task.steps.map((item, i) => (i === index ? { ...item, done: e.target.checked } : item)),
                      }),
                    )
                  }
                  className="h-6 w-6 shrink-0"
                />
                <span className={`min-w-0 break-words ${step.done ? 'text-ink-muted line-through' : 'text-ink'}`}>{step.text}</span>
              </label>
            </li>
          ))}
        </ul>
      )}

      {link && (
        <a
          href={link}
          target="_blank"
          rel={SAFE_LINK_REL}
          className="signal-running flex min-h-12 items-center justify-center gap-2 rounded-xl border px-4 text-base font-semibold"
        >
          <ExternalLink className="h-5 w-5" /> {isTest ? 'Open the page to test' : 'Open link'}
        </a>
      )}

      {wantsProof && (
        <div className="flex items-end gap-2">
          <label className="text-ink-secondary min-w-0 flex-1 text-sm">
            Receipt link or reference number (optional)
            <input
              value={proof}
              maxLength={500}
              onChange={(e) => setProofDraft(e.target.value)}
              className="field-input mt-1 w-full rounded-xl border px-3 py-2.5 text-base"
            />
          </label>
          {proofChanged && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(() => actions.update(task, proofPatch)).then((ok) => ok && setProofDraft(null))}
              className="btn-secondary min-h-12 rounded-xl px-4 text-base font-semibold disabled:opacity-60"
            >
              Save
            </button>
          )}
        </div>
      )}

      {asking ? (
        <div className="space-y-2">
          <label className="text-ink block text-base font-medium">
            {isTest ? 'What went wrong?' : 'What do you need help with?'}
            <textarea
              autoFocus
              rows={3}
              maxLength={900}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="field-input mt-1 w-full rounded-xl border px-3 py-2 text-base"
            />
          </label>
          <div className="flex gap-2">
            <button type="button" onClick={() => setAsking(false)} className={`${BUTTON} surface-muted text-ink-secondary`}>
              Cancel
            </button>
            <button type="button" disabled={busy || !note.trim()} onClick={() => void send()} className={`${BUTTON} btn-secondary border-transparent`}>
              Send
            </button>
          </div>
        </div>
      ) : task.stage === 'review' ? null : (
        <div className="flex flex-wrap gap-2">
          {isTest ? (
            <>
              <button type="button" disabled={busy} onClick={() => void run(() => actions.recordTest(task, true))} className={`${BUTTON} btn-approve inline-flex items-center justify-center gap-2 border-transparent`}>
                <Check className="h-5 w-5" /> It works
              </button>
              <button type="button" disabled={busy} onClick={() => setAsking(true)} className={`${BUTTON} signal-failed inline-flex items-center justify-center gap-2`}>
                <X className="h-5 w-5" /> Problem
              </button>
            </>
          ) : (
            <>
              {task.stage !== 'doing' && (
                <button type="button" disabled={busy} onClick={() => void run(() => actions.update(task, { stage: 'doing' }))} className={`${BUTTON} btn-cruising`}>
                  {task.stage === 'blocked' ? 'Start again' : 'Start'}
                </button>
              )}
              <button type="button" disabled={busy} onClick={() => void run(() => actions.update(task, { stage: 'done', ...proofPatch }))} className={`${BUTTON} btn-approve border-transparent`}>
                Done
              </button>
              {task.stage !== 'blocked' && (
                <button type="button" disabled={busy} onClick={() => setAsking(true)} className={`${BUTTON} surface-muted text-ink-secondary`}>
                  I'm stuck
                </button>
              )}
            </>
          )}
        </div>
      )}
    </li>
  );
}
