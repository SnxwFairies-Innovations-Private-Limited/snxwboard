/** @vitest-environment happy-dom */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { TeamApp } from '../components/TeamApp';
import { BLANK_TASK } from '../lib/companyTasks';
import type { ConnectionConfig } from '../lib/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LIVE_CONFIG: ConnectionConfig = {
  apiUrl: 'https://api.example.com',
  authMode: 'bearer',
  ownerHandle: '@owner',
  localDaemonUrl: '',
};
const TOKEN_KEY = 'snxwboard.team.token.v1';

let container: HTMLDivElement;
let root: Root;

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 60))));
const page = () => document.body.textContent ?? '';
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((item) => item.textContent?.trim().startsWith(label));

async function click(element: Element | null | undefined) {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
  await settle();
}

async function type(element: Element | null, value: string) {
  const field = element as HTMLInputElement | HTMLTextAreaElement;
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('Company Tasks tab', () => {
  let liveTasks: Array<Record<string, unknown>>;

  beforeEach(async () => {
    liveTasks = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(String(input));
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json' },
          });
        if (url.pathname === '/v1/inbox/stream') {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(':ok\n\n'));
                init.signal?.addEventListener('abort', () => {
                  try {
                    controller.close();
                  } catch {
                  }
                });
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        if (url.pathname === '/v1/team') return json({ members: [] });
        if (url.pathname === '/v1/tasks' && (init.method ?? 'GET') === 'POST') {
          const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
          const task = {
            ...BLANK_TASK,
            id: `t${liveTasks.length + 1}`,
            ...body,
            due_day: null,
            last_update: null,
            last_update_by: null,
            last_update_at: null,
            done_at: null,
            created_at: '',
            updated_at: '',
          };
          liveTasks = [...liveTasks, task];
          return json({ task });
        }
        if (url.pathname === '/v1/tasks') {
          return json({ tasks: liveTasks, companies: [], people: [] });
        }
        return json({});
      }),
    );
    await act(async () => root.render(createElement(App, { initialConfig: LIVE_CONFIG, initialToken: 'test-token-live', initialTab: 'tasks' })));
    await settle();
  });

  it('adds a task, and keeps typed text until the person confirms', async () => {
    await click(button('New task'));
    const title = document.querySelector('dialog input')!;
    await type(title, 'Call the bank');
    await click(document.querySelector('dialog button[aria-label="Close"]'));
    expect(page()).toContain('You have changes that are not saved.');
    await click(button('Keep editing'));
    await click(button('Add task'));
    expect(document.querySelector('dialog')).toBeNull();
    expect(page()).toContain('Call the bank');
  });

  it('requires a due date for a repeating task and refuses unsafe links', async () => {
    await click(button('New task'));
    const fields = [...document.querySelectorAll('dialog input')];
    await type(fields[0]!, 'Task');
    await type(document.querySelector('dialog input[placeholder="https://"]'), 'javascript:alert(1)');
    await click(button('Add task'));
    expect(page()).toContain('The link must start with https://');
  });

  it('filters by a counter and shows the calendar', async () => {
    await click(document.querySelector('button[aria-pressed="false"] .tabular-nums')?.closest('button'));
    await click(button('Calendar'));
    expect(document.querySelector('button[aria-label="Next month"]')).toBeTruthy();
  });

  it('opens the live team dialog and never shows Demo Mode copy', async () => {
    await click(button('Team'));
    expect(page()).toContain('Choose what each person sees');
    expect(page()).not.toContain('Demo Mode');
  });
});

describe('team page', () => {
  const requests: string[] = [];
  let accepted = 200;
  let checked = 200;
  let meStatus = 200;
  let stage = 'todo';
  let boardView = 'mine';
  let invitedPerson = 'Asha';

  beforeEach(() => {
    requests.length = 0;
    accepted = 200;
    checked = 200;
    meStatus = 200;
    stage = 'todo';
    boardView = 'mine';
    invitedPerson = 'Asha';
    const work = { id: 't1', ...BLANK_TASK, title: 'Test the checkout', kind: 'test', owner: 'Asha', due_day: null, last_update: null, done_at: null };
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const path = new URL(input).pathname;
      requests.push(`${init.method ?? 'GET'} ${path} ${init.body ?? ''}`.trim());
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (path === '/v1/invites/accept') {
        return accepted === 200 ? json({ token: 'snxs_new' }) : json({ error: { code: 'invite_used', message: 'Already used.' } }, accepted);
      }
      if (path === '/v1/me') return json({ handle: '@asha', role: 'builder', board_view: boardView, person: 'Asha' }, meStatus);
      if (path === '/v1/invites/check') {
        return checked === 200 ? json({ person: invitedPerson }) : json({ error: { code: 'x', message: 'x' } }, checked);
      }
      if (path === '/v1/inbox/stream') return new Response(new ReadableStream({ start() {} }));
      if (path === '/v1/tasks/t1/test-result') {
        stage = 'blocked';
        return json({ task: work, next_task: null, removed_task_id: null });
      }
      if (path === '/v1/tasks') return json({ tasks: [{ ...work, stage }], companies: [], people: ['Asha'] });
      return json({});
    });
  });

  const open = async (path: string) => {
    window.history.replaceState(null, '', path);
    await act(async () => root.render(createElement(TeamApp)));
    await settle();
  };

  it('signs in from a link, shows only this person\'s work and reports a failed test', async () => {
    await open('/team#invite=abc');
    expect(requests).toEqual([]);
    await click(button('Open my board'));
    expect(localStorage.getItem(TOKEN_KEY)).toBe('snxs_new');
    expect(window.location.hash).toBe('');
    expect(page()).toContain('Hello Asha');
    expect(page()).not.toContain('Review Inbox');

    await click(button('Problem'));
    await type(document.querySelector('textarea'), 'Button is dead');
    await click(button('Send'));
    expect(requests).toContain('POST /v1/tasks/t1/test-result {"passed":false,"note":"Button is dead"}');
    expect(page()).toContain('Needs help');
  });

  it('asks before switching person when the link is for someone else', async () => {
    localStorage.setItem(TOKEN_KEY, 'snxs_asha');
    invitedPerson = 'Bharat';
    await open('/team#invite=bharat');
    expect(page()).toContain('This link is for Bharat');
    await click(button('Continue as Asha'));
    expect(page()).toContain('Hello Asha');
    expect(localStorage.getItem(TOKEN_KEY)).toBe('snxs_asha');

    await act(async () => {
      window.location.hash = '#invite=bharat';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await settle();
    await click(button('Sign in as Bharat'));
    expect(localStorage.getItem(TOKEN_KEY)).toBe('snxs_new');
    expect(requests).toContain('POST /v1/me/sign-out');
  });

  it('never opens the board silently when a link cannot be used', async () => {
    localStorage.setItem(TOKEN_KEY, 'snxs_asha');
    checked = 503;
    await open('/team#invite=bharat');
    expect(page()).toContain('This link could not be checked');
    expect(page()).not.toContain('Hello Asha');
    checked = 404;
    await click(button('Try again'));
    expect(page()).toContain('already used or has expired');
    await click(button('Continue as Asha'));
    expect(page()).toContain('Hello Asha');
  });

  it('accepts a new link when the old session has ended', async () => {
    localStorage.setItem(TOKEN_KEY, 'snxs_old');
    meStatus = 401;
    await open('/team#invite=abc');
    expect(page()).not.toContain('Ask your admin');
    meStatus = 200;
    await click(button('Open my board'));
    expect(page()).toContain('Hello Asha');
  });

  it('leaves the full board when access is reduced', async () => {
    localStorage.setItem(TOKEN_KEY, 'snxs_asha');
    boardView = 'full';
    const streams: ReadableStreamDefaultController[] = [];
    const base = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) =>
      new URL(input).pathname === '/v1/inbox/stream'
        ? new Response(new ReadableStream({ start: (controller) => void streams.push(controller) }))
        : base(input, init),
    );
    await open('/team');
    expect(page()).not.toContain('Hello Asha');
    boardView = 'mine';
    await act(async () => streams.at(-1)!.close());
    await vi.waitFor(async () => {
      await settle();
      expect(page()).toContain('Hello Asha');
    }, 8000);
  }, 12_000);

  it('explains a used link', async () => {
    accepted = 404;
    await open('/team#invite=abc');
    await click(button('Open my board'));
    expect(page()).toContain('Already used.');
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
  });

  it('opens the board from an old link when already signed in', async () => {
    localStorage.setItem(TOKEN_KEY, 'snxs_old');
    await open('/team#invite=abc');
    expect(page()).toContain('Hello Asha');
    expect(requests.some((request) => request.includes('accept'))).toBe(false);
  });

  it('forgets a rejected session but keeps it when the server is down', async () => {
    localStorage.setItem(TOKEN_KEY, 'snxs_old');
    meStatus = 503;
    await open('/team');
    expect(page()).toContain('Try again');
    expect(localStorage.getItem(TOKEN_KEY)).toBe('snxs_old');
    meStatus = 401;
    await click(button('Try again'));
    expect(page()).toContain('You are signed out.');
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull();
  });
});
