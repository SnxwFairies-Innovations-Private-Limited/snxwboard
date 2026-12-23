import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Check, Copy, MessageCircle, Trash2 } from 'lucide-react';
import { getApiErrorMessage } from '../lib/api';
import type { CompanyTaskBoard } from '../lib/companyTasks';
import { SAFE_LINK_REL } from '../lib/security';
import {
  ACCESS_CHOICES,
  buildInviteMessage,
  buildSignInUrl,
  type SignInInvite,
  type TeamAccess,
  type TeamApi,
  type TeamMember,
} from '../lib/team';
import type { CompanyTaskActions } from '../lib/useCompanyTasks';
import { Dialog } from './Dialog';

export interface TeamDialogProps {
  board: CompanyTaskBoard;
  actions: CompanyTaskActions;
  teamApi: TeamApi | null;
  linkOrigin: string | null;
  isDemo: boolean;
  onClose: () => void;
}

const STATUS_LABEL: Record<TeamMember['status'], string> = {
  active: 'Signed in',
  invited: 'Link not opened yet',
  none: 'Not signed in',
};

export function TeamDialog({ board, actions, teamApi, linkOrigin, isDemo, onClose }: TeamDialogProps) {
  const [members, setMembers] = useState<TeamMember[] | null>(null);
  const [link, setLink] = useState<{ person: string; url: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [busyPerson, setBusyPerson] = useState('');

  const loadMembers = useCallback(async () => {
    if (!teamApi) return;
    try {
      setMembers(await teamApi.getTeam());
    } catch {
      setMembers(null);
    }
  }, [teamApi]);

  useEffect(() => void loadMembers(), [loadMembers]);

  const run = async (person: string, change: () => Promise<SignInInvite | null>) => {
    setBusyPerson(person);
    setError('');
    setCopied(false);
    setLink(null);
    try {
      const invite = await change();
      if (invite && linkOrigin) setLink({ person, url: buildSignInUrl(linkOrigin, invite.code) });
    } catch (err) {
      setError(getApiErrorMessage(err) ?? 'That did not work. Please try again.');
    }
    await loadMembers();
    setBusyPerson('');
  };

  const copyLink = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(buildInviteMessage(link.person, link.url));
      setCopied(true);
    } catch {
      setError('Copy is blocked in this browser. Select the link and copy it.');
    }
  };

  const canManage = teamApi !== null && members !== null;

  return (
    <Dialog title="Team and companies" onClose={onClose}>
      <div className="space-y-6">
        <section>
          <h3 className="text-ink text-sm font-semibold">Team</h3>
          <p className="text-ink-muted mt-0.5 text-xs">
            {canManage
              ? 'Choose what each person sees, then send them their sign-in link.'
              : isDemo
                ? 'Connect to your board to give people a sign-in.'
                : 'Only the owner or an admin can choose what each person sees.'}
          </p>
          <ul className="mt-3 divide-y divide-[var(--border-subtle)]">
            {board.people.map((person) => {
              const member = members?.find((item) => item.person === person);
              const locked = member?.role === 'owner' || member?.role === 'admin';
              const access: TeamAccess = !member || member.status === 'none' ? 'none' : member.board_view;
              const busy = busyPerson !== '';
              return (
                <li key={person} className="py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-ink truncate text-sm font-medium">{person}</p>
                      {canManage && (
                        <p className="text-ink-muted text-xs">
                          {locked ? 'Owner or admin' : STATUS_LABEL[member?.status ?? 'none']}
                        </p>
                      )}
                    </div>
                    {canManage && !locked && (
                      <>
                        <select
                          aria-label={`What ${person} sees`}
                          value={access}
                          disabled={busy}
                          onChange={(e) => {
                            const view = e.target.value as TeamAccess;
                            void run(person, async () => (await teamApi.setTeamAccess(person, view)).invite);
                          }}
                          className="field-input rounded-lg border px-2 py-2 text-sm"
                        >
                          {ACCESS_CHOICES.map((choice) => (
                            <option key={choice.id} value={choice.id}>
                              {choice.label}
                            </option>
                          ))}
                        </select>
                        {access !== 'none' && linkOrigin && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void run(person, () => teamApi.createSignInLink(person))}
                            className="surface-muted text-ink-secondary rounded-lg border px-3 py-2 text-sm"
                          >
                            New link
                          </button>
                        )}
                      </>
                    )}
                    {(canManage || isDemo) && (
                      <button
                        type="button"
                        aria-label={`Remove ${person}`}
                        disabled={busy}
                        onClick={() => {
                          setLink(null);
                          void actions.removePerson(person).then(loadMembers);
                        }}
                        className="text-ink-muted p-2"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                  {link?.person === person && (
                    <div className="signal-shipped mt-2 space-y-2 rounded-lg border px-3 py-2.5">
                      <p className="text-sm font-medium">
                        Send this link to {person}. It signs in one person, once, within 7 days.
                      </p>
                      <input
                        readOnly
                        aria-label={`Sign-in link for ${person}`}
                        value={link.url}
                        onFocus={(e) => e.target.select()}
                        className="field-input w-full rounded-lg border px-2 py-1.5 font-mono text-xs"
                      />
                      <div className="flex flex-wrap gap-2">
                        <a
                          href={`https://wa.me/?text=${encodeURIComponent(buildInviteMessage(person, link.url))}`}
                          target="_blank"
                          rel={SAFE_LINK_REL}
                          className="btn-approve inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-semibold"
                        >
                          <MessageCircle className="h-4 w-4" /> Send on WhatsApp
                        </a>
                        <button
                          type="button"
                          onClick={() => void copyLink()}
                          className="surface-panel text-ink inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-sm"
                        >
                          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                          {copied ? 'Copied' : 'Copy message'}
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
            {board.people.length === 0 && <li className="text-ink-muted py-3 text-sm">Add the first person below.</li>}
          </ul>
          {error && (
            <p role="alert" className="signal-failed mb-2 rounded-lg border px-3 py-2 text-sm">
              {error}
            </p>
          )}
          {canManage && !linkOrigin && (
            <p className="text-ink-muted mb-2 text-xs">
              Sign-in links are off here because this page is not built for the API you are connected to. Set
              VITE_SNXWBOARD_API_URL when you build it.
            </p>
          )}
          <AddRow label="Name of the person" button="Add person" max={40} onAdd={actions.addPerson} />
          {canManage && (
            <dl className="text-ink-muted mt-3 space-y-1 text-xs">
              {ACCESS_CHOICES.map((choice) => (
                <div key={choice.id} className="flex gap-1.5">
                  <dt className="text-ink-secondary font-medium">{choice.label}:</dt>
                  <dd>{choice.help}</dd>
                </div>
              ))}
            </dl>
          )}
        </section>

        <section>
          <h3 className="text-ink text-sm font-semibold">Companies</h3>
          <ul className="mt-2 divide-y divide-[var(--border-subtle)]">
            {board.companies.map((company) => (
              <li key={company.id} className="flex items-center justify-between gap-2 py-2">
                <span className="min-w-0">
                  <span className="text-ink block truncate text-sm font-medium">{company.name}</span>
                  {company.full_name && (
                    <span className="text-ink-muted block truncate text-xs">{company.full_name}</span>
                  )}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${company.name}`}
                  onClick={() => void actions.removeCompany(company.id)}
                  className="text-ink-muted p-2"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>
          <AddRow label="Name of the company" button="Add company" max={60} onAdd={actions.addCompany} />
        </section>
      </div>
    </Dialog>
  );
}

function AddRow({
  label,
  button,
  max,
  onAdd,
}: {
  label: string;
  button: string;
  max: number;
  onAdd: (name: string) => Promise<boolean>;
}) {
  const [name, setName] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (name.trim() && (await onAdd(name.trim()))) setName('');
  };
  return (
    <form onSubmit={(e) => void submit(e)} className="flex gap-2">
      <input
        aria-label={label}
        placeholder={label}
        maxLength={max}
        value={name}
        onChange={(e) => setName(e.target.value)}
        className="field-input min-w-0 flex-1 rounded-lg border px-3 py-2 text-sm"
      />
      <button type="submit" className="btn-secondary shrink-0 rounded-lg px-3 py-2 text-sm font-semibold">
        {button}
      </button>
    </form>
  );
}
