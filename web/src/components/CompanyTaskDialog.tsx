import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { ExternalLink, Plus, Trash2, X } from 'lucide-react';
import {
  CATEGORIES,
  KINDS,
  PRIORITIES,
  REPEAT_LABELS,
  STAGES,
  type CompanyTask,
  type CompanyTaskBoard,
  type CompanyTaskFields,
  type CompanyTaskUpdate,
} from '../lib/companyTasks';
import type { RepeatRule } from '../lib/recurrence';
import { SAFE_LINK_REL, sanitizeExternalUrl } from '../lib/security';
import type { CompanyTaskActions } from '../lib/useCompanyTasks';
import { Dialog } from './Dialog';
import { SafeText } from './SafeText';

const FIELD = 'field-input w-full rounded-lg border px-3 py-2 text-sm';

function Field({ label, wide, children }: { label: string; wide?: boolean; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className={wide ? 'sm:col-span-2' : ''}>
      <label htmlFor={id} className="text-ink-secondary mb-1 block text-xs font-medium">
        {label}
      </label>
      {children(id)}
    </div>
  );
}

export interface CompanyTaskDialogProps {
  task: CompanyTask | null;
  initial: CompanyTaskFields;
  board: CompanyTaskBoard;
  revision: number;
  actions: CompanyTaskActions;
  onClose: () => void;
}

export function CompanyTaskDialog({ task, initial, board, revision, actions, onClose }: CompanyTaskDialogProps) {
  const [saved] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [newStep, setNewStep] = useState('');
  const [updateText, setUpdateText] = useState('');
  const [updates, setUpdates] = useState<CompanyTaskUpdate[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [error, setError] = useState('');
  const taskId = task?.id;
  const { getUpdates } = actions;

  useEffect(() => {
    if (!taskId) return;
    let cancelled = false;
    getUpdates(taskId)
      .then((next) => {
        if (!cancelled) setUpdates(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [taskId, revision, getUpdates]);

  const fields = useMemo<CompanyTaskFields>(
    () => (newStep.trim() ? { ...draft, steps: [...draft.steps, { text: newStep.trim(), done: false }] } : draft),
    [draft, newStep],
  );
  const changes = useMemo(() => {
    const keys = Object.keys(fields) as (keyof CompanyTaskFields)[];
    return Object.fromEntries(
      keys.filter((key) => JSON.stringify(fields[key]) !== JSON.stringify(saved[key])).map((key) => [key, fields[key]]),
    ) as Partial<CompanyTaskFields>;
  }, [fields, saved]);
  const dirty = Object.keys(changes).length > 0 || updateText.trim() !== '';

  const set = <K extends keyof CompanyTaskFields>(key: K, value: CompanyTaskFields[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setError('');
  };

  const requestClose = () => {
    if (dirty && !busy) setConfirmClose(true);
    else if (!busy) onClose();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!fields.title.trim()) return setError('Please write what needs to be done.');
    if (fields.link.trim() && !sanitizeExternalUrl(fields.link)) {
      return setError('The link must start with https://');
    }
    if (fields.repeat_rule !== 'none' && !fields.due_date) return setError('A repeating task needs a due date.');
    setBusy(true);
    const posted = !task || !updateText.trim() || (await actions.postUpdate(task.id, updateText.trim()));
    if (posted) setUpdateText('');
    const ok =
      posted &&
      (!task
        ? await actions.create(fields)
        : Object.keys(changes).length === 0 || (await actions.update(task, changes)));
    setBusy(false);
    if (ok) onClose();
    else setError('Not saved. Your text is still here, so you can try again.');
  };

  const postUpdate = async () => {
    if (!task || !updateText.trim()) return;
    setBusy(true);
    if (await actions.postUpdate(task.id, updateText.trim())) setUpdateText('');
    setBusy(false);
  };

  const addStep = () => {
    if (!newStep.trim()) return;
    set('steps', [...draft.steps, { text: newStep.trim(), done: false }]);
    setNewStep('');
  };

  const openLink = sanitizeExternalUrl(draft.link);
  const proofLink = sanitizeExternalUrl(draft.proof);
  const people =
    draft.owner && !board.people.includes(draft.owner) ? [...board.people, draft.owner] : board.people;

  return (
    <Dialog title={task ? 'Task' : 'New task'} onClose={requestClose}>
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="What needs to be done" wide>
            {(id) => (
              <input
                id={id}
                autoFocus={!task}
                maxLength={200}
                value={draft.title}
                onChange={(e) => set('title', e.target.value)}
                className={`${FIELD} font-medium`}
              />
            )}
          </Field>
          <Field label="Who">
            {(id) => (
              <select id={id} value={draft.owner ?? ''} onChange={(e) => set('owner', e.target.value || null)} className={FIELD}>
                <option value="">Unassigned</option>
                {people.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Type">
            {(id) => (
              <select
                id={id}
                value={draft.kind}
                onChange={(e) => set('kind', e.target.value as CompanyTaskFields['kind'])}
                className={FIELD}
              >
                {KINDS.map((kind) => (
                  <option key={kind.id} value={kind.id}>
                    {kind.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Company">
            {(id) => (
              <select
                id={id}
                value={draft.company_id ?? ''}
                onChange={(e) => set('company_id', e.target.value || null)}
                className={FIELD}
              >
                <option value="">Group-wide</option>
                {board.companies.map((company) => (
                  <option key={company.id} value={company.id}>
                    {company.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Category">
            {(id) => (
              <select id={id} value={draft.category} onChange={(e) => set('category', e.target.value)} className={FIELD}>
                {CATEGORIES.map((category) => (
                  <option key={category}>{category}</option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Stage">
            {(id) => (
              <select
                id={id}
                value={draft.stage}
                onChange={(e) => set('stage', e.target.value as CompanyTaskFields['stage'])}
                className={FIELD}
              >
                {STAGES.map((stage) => (
                  <option key={stage.id} value={stage.id}>
                    {stage.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Priority">
            {(id) => (
              <select
                id={id}
                value={draft.priority}
                onChange={(e) => set('priority', e.target.value as CompanyTaskFields['priority'])}
                className={FIELD}
              >
                {PRIORITIES.map((priority) => (
                  <option key={priority.id} value={priority.id}>
                    {priority.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Due date">
            {(id) => (
              <input
                id={id}
                type="date"
                value={draft.due_date ?? ''}
                onChange={(e) => set('due_date', e.target.value || null)}
                className={FIELD}
              />
            )}
          </Field>
          <Field label="Repeats">
            {(id) => (
              <select
                id={id}
                value={draft.repeat_rule}
                onChange={(e) => set('repeat_rule', e.target.value as RepeatRule)}
                className={FIELD}
              >
                {(Object.keys(REPEAT_LABELS) as RepeatRule[]).map((rule) => (
                  <option key={rule} value={rule}>
                    {REPEAT_LABELS[rule]}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label={draft.kind === 'test' ? 'Page to test (link)' : 'Link'} wide>
            {(id) => (
              <div className="flex gap-2">
                <input
                  id={id}
                  inputMode="url"
                  maxLength={500}
                  placeholder="https://"
                  value={draft.link}
                  onChange={(e) => set('link', e.target.value)}
                  className={FIELD}
                />
                {openLink && <OpenButton href={openLink} />}
              </div>
            )}
          </Field>
          <Field label={draft.kind === 'test' ? 'What to check' : 'Notes'} wide>
            {(id) => (
              <textarea
                id={id}
                rows={3}
                maxLength={3000}
                value={draft.note}
                onChange={(e) => set('note', e.target.value)}
                className={FIELD}
              />
            )}
          </Field>
          <Field label="Proof (link, receipt or reference number)" wide>
            {(id) => (
              <div className="flex gap-2">
                <input
                  id={id}
                  maxLength={500}
                  value={draft.proof}
                  onChange={(e) => set('proof', e.target.value)}
                  className={FIELD}
                />
                {proofLink && <OpenButton href={proofLink} />}
              </div>
            )}
          </Field>
        </div>

        <fieldset>
          <legend className="text-ink-secondary mb-1 text-xs font-medium">Steps</legend>
          <ul className="space-y-1.5">
            {draft.steps.map((step, index) => (
              <li key={`${index}-${step.text}`} className="surface-muted flex items-center gap-2 rounded-lg border px-3 py-2">
                <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={step.done}
                    onChange={(e) =>
                      set('steps', draft.steps.map((item, i) => (i === index ? { ...item, done: e.target.checked } : item)))
                    }
                    className="h-4 w-4 shrink-0"
                  />
                  <span className={`break-words ${step.done ? 'text-ink-muted line-through' : ''}`}>{step.text}</span>
                </label>
                <button
                  type="button"
                  aria-label={`Remove step: ${step.text}`}
                  onClick={() => set('steps', draft.steps.filter((_, i) => i !== index))}
                  className="text-ink-muted p-1"
                >
                  <X className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>
          <div className="mt-1.5 flex gap-2">
            <input
              aria-label="New step"
              placeholder="Add a step"
              maxLength={200}
              value={newStep}
              onChange={(e) => setNewStep(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                e.preventDefault();
                addStep();
              }}
              className={FIELD}
            />
            <button
              type="button"
              onClick={addStep}
              aria-label="Add step"
              className="surface-muted text-ink-secondary shrink-0 rounded-lg border px-3"
            >
              <Plus className="h-4 w-4" />
            </button>
          </div>
        </fieldset>

        {task && (
          <section>
            <h3 className="text-ink-secondary mb-1 text-xs font-medium">Updates</h3>
            <div className="flex gap-2">
              <input
                aria-label="New update"
                placeholder="What happened?"
                maxLength={1000}
                value={updateText}
                onChange={(e) => setUpdateText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                  e.preventDefault();
                  void postUpdate();
                }}
                className={FIELD}
              />
              <button
                type="button"
                disabled={busy || !updateText.trim()}
                onClick={() => void postUpdate()}
                className="surface-muted text-ink-secondary shrink-0 rounded-lg border px-3 text-sm font-medium disabled:opacity-50"
              >
                Post
              </button>
            </div>
            <ul className="mt-2 max-h-48 space-y-2 overflow-y-auto">
              {updates.map((update) => (
                <li key={update.id} className="text-sm">
                  <p className="text-ink break-words whitespace-pre-wrap">
                    <SafeText text={update.body} />
                  </p>
                  <p className="text-ink-muted text-xs">
                    {update.actor.replace(/^@/, '')} ·{' '}
                    {new Date(update.created_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}
                  </p>
                </li>
              ))}
              {updates.length === 0 && <li className="text-ink-muted text-xs">No updates yet.</li>}
            </ul>
          </section>
        )}

        {error && (
          <p role="alert" className="signal-failed rounded-lg border px-3 py-2 text-sm">
            {error}
          </p>
        )}

        {confirmClose ? (
          <div role="alert" className="signal-needs-you flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2">
            <span className="text-sm font-medium">You have changes that are not saved.</span>
            <span className="flex gap-2">
              <button type="button" onClick={onClose} className="surface-panel text-ink rounded-lg border px-3 py-1.5 text-sm">
                Discard
              </button>
              <button
                type="button"
                autoFocus
                onClick={() => setConfirmClose(false)}
                className="btn-secondary rounded-lg px-3 py-1.5 text-sm font-semibold"
              >
                Keep editing
              </button>
            </span>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2">
            {task ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  void actions.remove(task).then((removed) => (removed ? onClose() : setBusy(false)));
                }}
                className="signal-failed inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-sm font-medium"
              >
                <Trash2 className="h-4 w-4" /> Delete
              </button>
            ) : (
              <span />
            )}
            <button
              type="submit"
              disabled={busy}
              className="btn-cruising rounded-lg px-5 py-2 text-sm font-semibold disabled:opacity-60"
            >
              {task ? 'Save' : 'Add task'}
            </button>
          </div>
        )}
      </form>
    </Dialog>
  );
}

function OpenButton({ href }: { href: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel={SAFE_LINK_REL}
      aria-label="Open link"
      className="surface-muted text-ink-secondary inline-flex shrink-0 items-center rounded-lg border px-3"
    >
      <ExternalLink className="h-4 w-4" />
    </a>
  );
}
