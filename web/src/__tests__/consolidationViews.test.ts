/** @vitest-environment happy-dom */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { GraphAndTimelineView } from '../components/GraphAndTimelineView';
import { OpsAndFactoryView } from '../components/OpsAndFactoryView';
import { ProjectsAndBacklogView } from '../components/ProjectsAndBacklogView';
import { ShipMatrixView } from '../components/ShipMatrixView';
import { WorkspaceToolsView } from '../components/WorkspaceToolsView';
import {
  DEMO_CARDS,
  DEMO_FACTORY_SUMMARY,
  DEMO_NOTES,
  DEMO_OPS_DIGESTS,
  DEMO_OPS_EVENTS,
  DEMO_PROJECTS,
  DEMO_SCHEDULES,
  DEMO_SHIP_REPOS,
  DEMO_STANDUP,
  DEMO_TEMPLATES,
  DEMO_WORK_LOGS,
} from '../lib/demoData';

describe('consolidated cockpit views', () => {
  it('renders ops feed and factory pipeline and neutralizes unsafe links/scripts', () => {
    const xssEvent = {
      ...DEMO_OPS_EVENTS[0]!,
      id: 'evt_xss',
      title: '<script>alert(1)</script> Bad event',
      detail: 'Click javascript:alert(1)',
      link: 'javascript:alert(1)',
    };
    const opsHtml = renderToStaticMarkup(
      createElement(OpsAndFactoryView, {
        mode: 'ops',
        events: [xssEvent, ...DEMO_OPS_EVENTS],
        digests: DEMO_OPS_DIGESTS,
        summary: DEMO_FACTORY_SUMMARY,
      }),
    );
    expect(opsHtml).toContain('Ops Feed');
    expect(opsHtml).toContain('Daily Digests');
    expect(opsHtml).not.toContain('<script>');
    expect(opsHtml).not.toContain('href="javascript:');

    const factoryHtml = renderToStaticMarkup(
      createElement(OpsAndFactoryView, {
        mode: 'factory',
        events: DEMO_OPS_EVENTS,
        digests: DEMO_OPS_DIGESTS,
        summary: DEMO_FACTORY_SUMMARY,
      }),
    );
    expect(factoryHtml).toContain('Delivery Factory');
    expect(factoryHtml).toContain('Stage 1');
    expect(factoryHtml).toContain('Throughput by repository');
  });

  it('renders ship matrix, projects, graph, and workspace views with XSS escaping', () => {
    const shipHtml = renderToStaticMarkup(
      createElement(ShipMatrixView, {
        shipStatus: {
          ...DEMO_SHIP_REPOS,
          repos: [
            {
              ...DEMO_SHIP_REPOS.repos[0]!,
              repo: 'example/xss-check',
              last_error: '<img src=x onerror=alert(1)>',
            },
            ...DEMO_SHIP_REPOS.repos,
          ],
        },
        onUpsertRepo: vi.fn(async () => undefined),
        onDeleteRepo: vi.fn(async () => undefined),
      }),
    );
    expect(shipHtml).toContain('Ship Matrix');
    expect(shipHtml).toContain('example/edge-control');
    expect(shipHtml).not.toContain('<img src=x');

    const projHtml = renderToStaticMarkup(
      createElement(ProjectsAndBacklogView, {
        projects: DEMO_PROJECTS,
        cards: DEMO_CARDS,
        onCreateProject: vi.fn(async () => undefined),
        onUpdateProject: vi.fn(async () => undefined),
        onDeleteProject: vi.fn(async () => undefined),
        onPatchCard: vi.fn(async () => undefined),
      }),
    );
    expect(projHtml).toContain('Projects &amp; Backlog');
    expect(projHtml).toContain('Edge Control Plane');

    const graphHtml = renderToStaticMarkup(
      createElement(GraphAndTimelineView, {
        cards: [
          ...DEMO_CARDS,
          {
            ...DEMO_CARDS[0]!,
            id: 'card_blocked_demo',
            title: 'Dependent card',
            blocked_by: [DEMO_CARDS[0]!.id],
          },
        ],
        schedules: DEMO_SCHEDULES,
      }),
    );
    expect(graphHtml).toContain('Card dependency graph');
    expect(graphHtml).toContain('dep-arrow');

    const workspaceHtml = renderToStaticMarkup(
      createElement(WorkspaceToolsView, {
        standup: DEMO_STANDUP,
        notes: [
          {
            ...DEMO_NOTES[0]!,
            id: 'note_xss',
            body: '<script>alert(2)</script> safe text',
          },
          ...DEMO_NOTES,
        ],
        templates: DEMO_TEMPLATES,
        workLogs: DEMO_WORK_LOGS,
        totalWorkSeconds: 5700,
        cards: DEMO_CARDS,
        projects: DEMO_PROJECTS,
        onCreateNote: vi.fn(async () => undefined),
        onUpdateNote: vi.fn(async () => undefined),
        onDeleteNote: vi.fn(async () => undefined),
        onCreateTemplate: vi.fn(async () => undefined),
        onDeleteTemplate: vi.fn(async () => undefined),
        onSpawnCard: vi.fn(async () => undefined),
        onCreateWorkLog: vi.fn(async () => undefined),
        onDeleteWorkLog: vi.fn(async () => undefined),
      }),
    );
    expect(workspaceHtml).toContain('Workspace');
    expect(workspaceHtml).toContain('# Standup');
    expect(workspaceHtml).not.toContain('<script>');
  });
});
