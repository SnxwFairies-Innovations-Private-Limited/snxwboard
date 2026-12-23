import { useState, type FormEvent } from 'react';
import { formatDue, REPEAT_LABELS, type CompanyTaskBoard } from '../lib/companyTasks';
import { COMPLIANCE_NOTE, COMPLIANCE_PRESETS, todayInIndia } from '../lib/recurrence';
import type { CompanyTaskActions } from '../lib/useCompanyTasks';
import { Dialog } from './Dialog';

export interface CompliancePresetsDialogProps {
  board: CompanyTaskBoard;
  companyId: string | null;
  actions: CompanyTaskActions;
  onClose: () => void;
}

export function CompliancePresetsDialog({ board, companyId, actions, onClose }: CompliancePresetsDialogProps) {
  const [company, setCompany] = useState(companyId ?? '');
  const [owner, setOwner] = useState('');
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const today = todayInIndia();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (chosen.length === 0) return;
    setBusy(true);
    const added = await actions.addPresets({ company_id: company || null, owner: owner || null, presets: chosen });
    setBusy(false);
    if (added) onClose();
  };

  return (
    <Dialog title="Add compliance dates" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-ink-secondary text-xs font-medium">
            Company
            <select
              value={company}
              onChange={(e) => setCompany(e.target.value)}
              className="field-input mt-1 w-full rounded-lg border px-3 py-2 text-sm"
            >
              <option value="">Group-wide</option>
              {board.companies.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          <label className="text-ink-secondary text-xs font-medium">
            Who
            <select
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
              className="field-input mt-1 w-full rounded-lg border px-3 py-2 text-sm"
            >
              <option value="">Unassigned</option>
              {board.people.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        </div>
        <ul className="grid gap-2 sm:grid-cols-2">
          {COMPLIANCE_PRESETS.map((preset) => (
            <li key={preset.key}>
              <label className="surface-muted flex h-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-sm">
                <input
                  type="checkbox"
                  checked={chosen.includes(preset.key)}
                  onChange={(e) =>
                    setChosen((prev) =>
                      e.target.checked ? [...prev, preset.key] : prev.filter((key) => key !== preset.key),
                    )
                  }
                  className="mt-0.5 h-4 w-4 shrink-0"
                />
                <span>
                  <span className="text-ink block font-medium">{preset.label}</span>
                  <span className="text-ink-muted block text-xs">
                    Next: {formatDue(preset.first(today), today)} · {REPEAT_LABELS[preset.rule]}
                  </span>
                </span>
              </label>
            </li>
          ))}
        </ul>
        <p className="text-ink-muted text-xs">{COMPLIANCE_NOTE}</p>
        <div className="flex justify-end">
          <button
            type="submit"
            disabled={busy || chosen.length === 0}
            className="btn-cruising rounded-lg px-5 py-2 text-sm font-semibold disabled:opacity-60"
          >
            {chosen.length === 0 ? 'Choose dates to add' : `Add ${chosen.length}`}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
