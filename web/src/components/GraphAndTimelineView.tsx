import { useMemo, useState } from 'react';
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  GitFork,
} from 'lucide-react';
import { SafeText } from './SafeText';
import type { Card, Schedule } from '../lib/types';

export interface GraphAndTimelineViewProps {
  cards: Card[];
  schedules: Schedule[];
}

type SubView = 'graph' | 'calendar';

interface PositionedNode {
  card: Card;
  col: number;
  x: number;
  y: number;
}

const NODE_W = 200;
const NODE_H = 66;
const COL_GAP = 64;
const ROW_GAP = 22;

function buildDagLayout(cards: Card[]): {
  nodes: PositionedNode[];
  edges: Array<{ from: PositionedNode; to: PositionedNode }>;
  width: number;
  height: number;
} {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const depthMemo = new Map<string, number>();

  const computeDepth = (id: string, stack: Set<string>): number => {
    const cached = depthMemo.get(id);
    if (cached !== undefined) return cached;
    if (stack.has(id)) return 0;
    const card = byId.get(id);
    if (!card || card.blocked_by.length === 0) {
      depthMemo.set(id, 0);
      return 0;
    }
    stack.add(id);
    let maxParent = 0;
    for (const blockerId of card.blocked_by) {
      if (byId.has(blockerId)) {
        maxParent = Math.max(maxParent, computeDepth(blockerId, stack) + 1);
      }
    }
    stack.delete(id);
    depthMemo.set(id, maxParent);
    return maxParent;
  };

  const columns = new Map<number, Card[]>();
  let maxCol = 0;
  for (const card of cards) {
    const col = computeDepth(card.id, new Set());
    maxCol = Math.max(maxCol, col);
    const list = columns.get(col) ?? [];
    list.push(card);
    columns.set(col, list);
  }

  const nodes: PositionedNode[] = [];
  const nodeMap = new Map<string, PositionedNode>();
  let maxRows = 1;

  for (let col = 0; col <= maxCol; col += 1) {
    const colCards = columns.get(col) ?? [];
    maxRows = Math.max(maxRows, colCards.length);
    colCards.forEach((card, rowIdx) => {
      const node: PositionedNode = {
        card,
        col,
        x: 24 + col * (NODE_W + COL_GAP),
        y: 24 + rowIdx * (NODE_H + ROW_GAP),
      };
      nodes.push(node);
      nodeMap.set(card.id, node);
    });
  }

  const edges: Array<{ from: PositionedNode; to: PositionedNode }> = [];
  for (const card of cards) {
    const to = nodeMap.get(card.id);
    if (!to) continue;
    for (const blockerId of card.blocked_by) {
      const from = nodeMap.get(blockerId);
      if (from) edges.push({ from, to });
    }
  }

  return {
    nodes,
    edges,
    width: Math.max(480, 48 + (maxCol + 1) * NODE_W + maxCol * COL_GAP),
    height: Math.max(240, 48 + maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP),
  };
}

function monthKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function GraphAndTimelineView({ cards, schedules }: GraphAndTimelineViewProps) {
  const [subView, setSubView] = useState<SubView>('graph');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [viewMonth, setViewMonth] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });

  const layout = useMemo(() => buildDagLayout(cards), [cards]);

  const highlighted = useMemo(() => {
    const set = new Set<string>();
    if (!selectedId) return set;
    set.add(selectedId);
    const byId = new Map(cards.map((c) => [c.id, c]));
    const walkUp = (id: string) => {
      const card = byId.get(id);
      if (!card) return;
      for (const b of card.blocked_by) {
        if (!set.has(b) && byId.has(b)) {
          set.add(b);
          walkUp(b);
        }
      }
    };
    const walkDown = (id: string) => {
      for (const card of cards) {
        if (card.blocked_by.includes(id) && !set.has(card.id)) {
          set.add(card.id);
          walkDown(card.id);
        }
      }
    };
    walkUp(selectedId);
    walkDown(selectedId);
    return set;
  }, [cards, selectedId]);

  const selectedCard = useMemo(
    () => cards.find((c) => c.id === selectedId) ?? null,
    [cards, selectedId],
  );

  const calendarItems = useMemo(() => {
    const items: Array<{ date: string; kind: 'due' | 'snooze' | 'cron'; label: string }> = [];
    for (const c of cards) {
      if (c.due_date) items.push({ date: c.due_date.slice(0, 10), kind: 'due', label: c.title });
      if (c.snoozed_until) {
        items.push({ date: c.snoozed_until.slice(0, 10), kind: 'snooze', label: `Snoozed: ${c.title}` });
      }
    }
    for (const s of schedules) {
      if (s.next_run_at) {
        items.push({ date: s.next_run_at.slice(0, 10), kind: 'cron', label: s.name || s.cron });
      }
    }
    return items.sort((a, b) => a.date.localeCompare(b.date));
  }, [cards, schedules]);

  const gridDays = useMemo(() => {
    const year = viewMonth.getFullYear();
    const month = viewMonth.getMonth();
    const firstWeekday = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const cells: Array<{ day: number | null; iso: string | null }> = [];
    for (let i = 0; i < firstWeekday; i += 1) cells.push({ day: null, iso: null });
    for (let d = 1; d <= daysInMonth; d += 1) {
      cells.push({
        day: d,
        iso: `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      });
    }
    return cells;
  }, [viewMonth]);

  const itemsByDate = useMemo(() => {
    const map = new Map<string, typeof calendarItems>();
    for (const item of calendarItems) {
      const list = map.get(item.date) ?? [];
      list.push(item);
      map.set(item.date, list);
    }
    return map;
  }, [calendarItems]);

  const currentMonthStr = monthKey(viewMonth);

  return (
    <section aria-label="Dependency Graph and Timeline" className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-ink flex items-center gap-2 text-lg font-semibold tracking-tight">
            <GitFork className="h-5 w-5" />
            Graph & Timeline
          </h1>
          <p className="text-ink-muted text-xs">
            Inspect blocker chains across cards and track due dates, snoozes, and scheduled runs.
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSubView('graph')}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
              subView === 'graph'
                ? 'btn-secondary'
                : 'surface-muted text-ink-secondary hover:opacity-90'
            }`}
          >
            <GitFork className="h-3.5 w-3.5" />
            Dependency Graph
          </button>
          <button
            type="button"
            onClick={() => setSubView('calendar')}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
              subView === 'calendar'
                ? 'btn-secondary'
                : 'surface-muted text-ink-secondary hover:opacity-90'
            }`}
          >
            <Calendar className="h-3.5 w-3.5" />
            Calendar & Timeline
          </button>
        </div>
      </div>

      {subView === 'graph' && (
        <div className="space-y-4">
          <div className="surface-panel overflow-x-auto rounded-2xl border p-3">
            {layout.nodes.length === 0 ? (
              <p className="text-ink-muted py-10 text-center text-xs">
                No cards available to graph yet.
              </p>
            ) : (
              <svg
                role="img"
                aria-label="Card dependency graph"
                width={layout.width}
                height={layout.height}
                viewBox={`0 0 ${layout.width} ${layout.height}`}
                className="block"
              >
                <defs>
                  <marker
                    id="dep-arrow"
                    markerWidth="8"
                    markerHeight="8"
                    refX="7"
                    refY="4"
                    orient="auto"
                  >
                    <path d="M0,0 L8,4 L0,8 Z" fill="currentColor" className="text-ink-muted" />
                  </marker>
                </defs>
                {layout.edges.map((edge) => {
                  const active =
                    !selectedId ||
                    (highlighted.has(edge.from.card.id) && highlighted.has(edge.to.card.id));
                  const x1 = edge.from.x + NODE_W;
                  const y1 = edge.from.y + NODE_H / 2;
                  const x2 = edge.to.x;
                  const y2 = edge.to.y + NODE_H / 2;
                  const mid = (x1 + x2) / 2;
                  return (
                    <path
                      key={`${edge.from.card.id}->${edge.to.card.id}`}
                      d={`M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={active && selectedId ? 2.2 : 1.5}
                      markerEnd="url(#dep-arrow)"
                      className={active ? 'text-[#3D6BFF] dark:text-[#85D0FF]' : 'text-ink-muted opacity-25'}
                    />
                  );
                })}
                {layout.nodes.map((node) => {
                  const dimmed = Boolean(selectedId) && !highlighted.has(node.card.id);
                  const isSelected = selectedId === node.card.id;
                  return (
                    <g
                      key={node.card.id}
                      transform={`translate(${node.x}, ${node.y})`}
                      onClick={() =>
                        setSelectedId((prev) => (prev === node.card.id ? null : node.card.id))
                      }
                      className="cursor-pointer"
                      opacity={dimmed ? 0.35 : 1}
                    >
                      <rect
                        width={NODE_W}
                        height={NODE_H}
                        rx="12"
                        fill="var(--bg-surface)"
                        stroke={isSelected ? '#3D6BFF' : 'var(--border-subtle)'}
                        strokeWidth={isSelected ? 2 : 1}
                      />
                      <text
                        x="12"
                        y="22"
                        fontSize="10"
                        fontFamily="monospace"
                        fill="var(--text-muted)"
                      >
                        {node.card.edge_status} · {node.card.assignee_handle}
                      </text>
                      <text
                        x="12"
                        y="44"
                        fontSize="12"
                        fontWeight="600"
                        fill="var(--text-primary)"
                      >
                        {node.card.title.length > 26
                          ? `${node.card.title.slice(0, 25)}…`
                          : node.card.title}
                      </text>
                    </g>
                  );
                })}
              </svg>
            )}
          </div>

          {selectedCard && (
            <div className="surface-panel flex flex-wrap items-start justify-between gap-3 rounded-2xl border p-4 text-xs">
              <div className="space-y-1">
                <p className="text-ink-muted font-mono text-[10px]">
                  {selectedCard.id} · {selectedCard.edge_status}
                </p>
                <h2 className="text-ink text-sm font-semibold">
                  <SafeText text={selectedCard.title} />
                </h2>
                <p className="text-ink-secondary">
                  Blocked by:{' '}
                  {selectedCard.blocked_by.length > 0
                    ? selectedCard.blocked_by.join(', ')
                    : 'none'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedId(null)}
                className="surface-muted text-ink-secondary rounded-lg border px-2.5 py-1 text-[11px]"
              >
                Clear highlight
              </button>
            </div>
          )}
        </div>
      )}

      {subView === 'calendar' && (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="surface-panel space-y-4 rounded-2xl border p-4 lg:col-span-2">
            <div className="flex items-center justify-between">
              <h2 className="text-ink font-mono text-sm font-semibold">{currentMonthStr}</h2>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Previous month"
                  onClick={() =>
                    setViewMonth(
                      (prev) => new Date(prev.getFullYear(), prev.getMonth() - 1, 1),
                    )
                  }
                  className="surface-muted text-ink-secondary rounded-lg border p-1.5"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const now = new Date();
                    setViewMonth(new Date(now.getFullYear(), now.getMonth(), 1));
                  }}
                  className="surface-muted text-ink-secondary rounded-lg border px-2.5 py-1 text-xs"
                >
                  Today
                </button>
                <button
                  type="button"
                  aria-label="Next month"
                  onClick={() =>
                    setViewMonth(
                      (prev) => new Date(prev.getFullYear(), prev.getMonth() + 1, 1),
                    )
                  }
                  className="surface-muted text-ink-secondary rounded-lg border p-1.5"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-medium text-ink-muted">
              {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => (
                <div key={d} className="py-1">
                  {d}
                </div>
              ))}
            </div>
            <div className="grid grid-cols-7 gap-1">
              {gridDays.map((cell, idx) => {
                const dayItems = cell.iso ? (itemsByDate.get(cell.iso) ?? []) : [];
                return (
                  <div
                    key={cell.iso ?? `empty-${idx}`}
                    className={`min-h-[68px] rounded-xl border p-1.5 text-[10px] ${
                      cell.day ? 'surface-muted border-[var(--border-subtle)]' : 'border-transparent'
                    }`}
                  >
                    {cell.day && (
                      <>
                        <div className="text-ink-muted font-mono tabular-nums">{cell.day}</div>
                        <div className="mt-1 space-y-0.5">
                          {dayItems.slice(0, 2).map((item, i) => (
                            <div
                              key={`${cell.iso}-${i}`}
                              className={`truncate rounded px-1 py-0.5 font-medium ${
                                item.kind === 'due'
                                  ? 'signal-needs-you'
                                  : item.kind === 'cron'
                                    ? 'signal-running'
                                    : 'surface-panel text-ink-secondary'
                              }`}
                            >
                              {item.label}
                            </div>
                          ))}
                          {dayItems.length > 2 && (
                            <div className="text-ink-muted">+{dayItems.length - 2} more</div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          <aside className="space-y-3">
            <h2 className="text-ink text-sm font-semibold">Upcoming Agenda</h2>
            {calendarItems.length === 0 ? (
              <div className="surface-panel rounded-2xl border p-5 text-xs text-ink-muted">
                No dated cards, snoozes, or upcoming cron runs yet.
              </div>
            ) : (
              <div className="surface-panel divide-y divide-[var(--border-subtle)] rounded-2xl border">
                {calendarItems.slice(0, 12).map((item, i) => (
                  <div key={`${item.date}-${i}`} className="flex items-start justify-between gap-2 p-3 text-xs">
                    <div className="min-w-0">
                      <p className="text-ink truncate font-medium">
                        <SafeText text={item.label} />
                      </p>
                      <span className="text-ink-muted font-mono text-[10px]">{item.kind}</span>
                    </div>
                    <span className="text-ink-muted shrink-0 font-mono text-[11px] tabular-nums">
                      {item.date}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </aside>
        </div>
      )}
    </section>
  );
}
