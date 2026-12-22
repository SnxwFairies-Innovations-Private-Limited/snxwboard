import { useState } from 'react';
import {
  ArrowRight,
  Check,
  Cloud,
  Copy,
  ExternalLink,
  Layers,
  Link2,
  PauseCircle,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Waypoints,
  X,
} from 'lucide-react';

export interface CockpitHeroProps {
  onExploreDemo: () => void;
  onConnectEdge: () => void;
  onDismiss: () => void;
}

const QUICK_START_SCRIPT = [
  'curl -fsSL https://snxwboard.app/install.sh | sh',
  'snxw up    # leave it running, then in a new terminal:',
  'snxw connect claude && snxw connect codex && snxw connect cursor',
].join('\n');

const AGENTS = [
  { name: 'Claude Code', cmd: 'snxw connect claude' },
  { name: 'Codex CLI', cmd: 'snxw connect codex' },
  { name: 'Cursor', cmd: 'snxw connect cursor' },
  { name: 'OpenCode', cmd: 'snxw connect opencode' },
  { name: 'Antigravity', cmd: 'POST /mcp' },
] as const;

const PILLARS = [
  {
    icon: ShieldCheck,
    title: 'Outbound-only, zero open ports',
    detail:
      'Local Go daemon (SQLite WAL) pushes signed gzip batches outbound; zero exposed home or VM ports.',
  },
  {
    icon: PauseCircle,
    title: 'Human-paced Review Inbox',
    detail:
      'WIP cap (MAX_NEEDS_YOU) pauses new agent claims when your queue fills, plus 2h Snooze.',
  },
  {
    icon: ShieldAlert,
    title: 'Fail-closed 403 Governance',
    detail:
      'Builders can never approve their own cards or write snxw://standards.',
  },
  {
    icon: Layers,
    title: '1-click Promote -> Standards',
    detail:
      'Turn "no, because" revision feedback into permanent MCP rules every agent reads.',
  },
  {
    icon: Waypoints,
    title: 'Local agent handoffs',
    detail:
      'One session leaves structured, redacted context; another picks it up over MCP. No nested agents.',
  },
  {
    icon: Cloud,
    title: 'Optional cloud sandboxes',
    detail:
      'Bring your own Cloudflare account for isolated repo checkouts, up to 8 vCPU and 24 GiB, with a hard time limit.',
  },
  {
    icon: Link2,
    title: 'Clip a URL to a note',
    detail:
      'webxtract pulls the title, authors, date, and clean text from an article without calling an LLM.',
  },
] as const;

export function CockpitHero({ onExploreDemo, onConnectEdge, onDismiss }: CockpitHeroProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(QUICK_START_SCRIPT);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section
      aria-label="SnxwBoard Decision Cockpit Overview"
      className="surface-panel relative mb-7 overflow-hidden rounded-2xl border p-5 sm:p-7"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium">
          <span className="signal-running inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5">
            MIT Open Source
          </span>
          <span className="signal-shipped inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5">
            Outbound-only · zero open ports
          </span>
          <span className="surface-muted text-ink-secondary inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5">
            $0/mo on Cloudflare Free
          </span>
        </div>

        <button
          type="button"
          onClick={onDismiss}
          aria-label="Hide overview"
          className="surface-muted text-ink-muted inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition hover:opacity-90"
        >
          <X className="h-3.5 w-3.5" />
          Hide
        </button>
      </div>

      <div className="mt-5 grid gap-6 lg:grid-cols-12 lg:items-start">
        <div className="space-y-4 lg:col-span-7">
          <h2 className="text-ink text-2xl font-bold tracking-tight sm:text-3xl">
            Keep the decisions. Delegate the grind.
          </h2>
          <p className="text-ink-secondary max-w-2xl text-sm leading-relaxed">
            An open-source Go + Cloudflare decision cockpit for Claude Code, Codex, Cursor, and OpenCode —
            protecting human attention, blocking self-approving agents (403), and turning your exact
            taste into permanent MCP standards.
          </p>

          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={onExploreDemo}
              className="btn-cruising inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold transition"
            >
              <span>Explore Demo Inbox</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={onConnectEdge}
              className="btn-secondary inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold transition hover:opacity-90"
            >
              <span>Connect api.snxwboard.app</span>
            </button>

            <a
              href="https://github.com/SnxwFairies-Innovations-Private-Limited/snxwboard"
              target="_blank"
              rel="noopener noreferrer"
              className="surface-muted text-ink-secondary inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-medium transition hover:opacity-90"
            >
              <span>GitHub (MIT)</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>

          <div className="pt-2">
            <p className="text-ink-muted mb-2 text-[11px] font-semibold uppercase tracking-wider">
              Bring your own agents
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {AGENTS.map((agent) => (
                <div
                  key={agent.name}
                  className="surface-muted flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs"
                >
                  <span className="text-ink font-semibold">{agent.name}</span>
                  <code className="text-ink-secondary font-mono text-[11px]">{agent.cmd}</code>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="space-y-3 lg:col-span-5">
          <div className="surface-muted overflow-hidden rounded-xl border">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3.5 py-2">
              <div className="text-ink-secondary flex items-center gap-1.5 font-mono text-[11px] font-medium">
                <Terminal className="h-3.5 w-3.5" />
                <span>Quick start · local daemon</span>
              </div>
              <button
                type="button"
                onClick={handleCopy}
                className="surface-panel text-ink-secondary inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition hover:opacity-90"
              >
                {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <pre className="text-ink overflow-x-auto p-3.5 font-mono text-[11px] leading-relaxed">
              {QUICK_START_SCRIPT}
            </pre>
          </div>
        </div>
      </div>

      <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {PILLARS.map((pillar) => {
          const Icon = pillar.icon;
          return (
            <div key={pillar.title} className="surface-muted rounded-xl border p-3.5">
              <div className="text-ink flex items-center gap-2 text-xs font-semibold">
                <Icon className="text-ink-secondary h-4 w-4 shrink-0" />
                <span>{pillar.title}</span>
              </div>
              <p className="text-ink-muted mt-1.5 text-xs leading-relaxed">{pillar.detail}</p>
            </div>
          );
        })}
      </div>
    </section>
  );
}
