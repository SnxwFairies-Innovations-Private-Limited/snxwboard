/** @vitest-environment happy-dom */
import { renderToStaticMarkup } from 'react-dom/server';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { DeliveryBoard } from '../components/DeliveryBoard';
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
  DEMO_SANDBOX_RUNS,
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

  it('dispatches and stops sandboxes and renders runner output as inert text', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const readyCard = DEMO_CARDS.find((c) => c.status === 'ready' && c.blocked_by.length === 0)!;
    const blockedCard = DEMO_CARDS.find((c) => c.status === 'ready' && c.blocked_by.length > 0)!;
    const onDispatchCard = vi.fn(async () => undefined);
    const onStopRun = vi.fn(async () => undefined);
    const hostileRun = {
      ...DEMO_SANDBOX_RUNS[0]!,
      id: 'run_hostile',
      card_id: readyCard.id,
      summary: '<img src=x onerror=alert(1)> javascript:alert(1)',
      diff_excerpt: '<script>alert(2)</script>',
    };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const render = (cards: typeof DEMO_CARDS) =>
      act(async () => {
        root.render(
          createElement(DeliveryBoard, {
            key: cards[0]!.id,
            cards,
            messages: [],
            ownerHandle: '@owner',
            availableHandles: [],
            onCreateCard: vi.fn(async () => undefined),
            onPostMessage: vi.fn(async () => undefined),
            runs: [hostileRun],
            onDispatchCard,
            onStopRun,
          }),
        );
      });
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;

    await render([readyCard]);
    expect(container.textContent).toContain('8 vCPU / 24 GiB');
    expect(container.textContent).toContain('<script>alert(2)</script>');
    expect(container.querySelector('script, img')).toBeNull();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();

    await act(async () => button('Dispatch Sandbox').click());
    expect(onDispatchCard).toHaveBeenCalledWith(readyCard.id, {
      tier: 'standard',
      agent: 'opencode',
      repo: readyCard.repo,
      prompt: undefined,
    });
    await act(async () => button('Stop').click());
    expect(onStopRun).toHaveBeenCalledWith('run_hostile');

    await render([blockedCard]);
    expect(button('Dispatch Sandbox').disabled).toBe(true);
    await act(async () => root.unmount());
    container.remove();
  });

  it('clips a URL from the notes view and keeps hostile note text inert', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const onClipNote = vi.fn(async () => true);
    const noop = vi.fn(async () => undefined);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(WorkspaceToolsView, {
          standup: DEMO_STANDUP,
          notes: [
            {
              ...DEMO_NOTES[0]!,
              title: '<img src=x onerror=alert(1)>',
              body: 'Source: https://example.com/post\n\n<script>alert(1)</script> javascript:alert(1)',
            },
          ],
          templates: [],
          workLogs: [],
          totalWorkSeconds: 0,
          cards: [],
          projects: [],
          onCreateNote: noop,
          onUpdateNote: noop,
          onDeleteNote: noop,
          onCreateTemplate: noop,
          onDeleteTemplate: noop,
          onSpawnCard: noop,
          onCreateWorkLog: noop,
          onDeleteWorkLog: noop,
          onClipNote,
        }),
      );
    });
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent?.includes('Notes & Runbooks'))!
        .click();
    });
    expect(container.querySelector('script, img')).toBeNull();
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Article URL"]')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(input, 'https://example.com/post');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onClipNote).toHaveBeenCalledWith({
      url: 'https://example.com/post',
      tags: [],
      project_id: null,
    });
    expect(input.value).toBe('');
    await act(async () => root.unmount());
    container.remove();
  });
});
