import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDecisionPayload } from '../components/ReviewInbox';
import {
  getApiErrorMessage,
  mapEdgeCard,
  mapEdgeMessage,
  mapEdgePresence,
  SnxwBoardClient,
  type RawCardInput,
  type RawMessageInput,
  type RawPresenceInput,
} from '../lib/api';
import { BLANK_TASK, splitBackup } from '../lib/companyTasks';
import type { EdgeRole, SSEEvent } from '../lib/types';

interface EdgeEnvLike {
  CORS_ALLOWED_ORIGINS?: string;
  OPS_INGEST_SECRET?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  SANDBOX_DISPATCH_URL?: string;
  SANDBOX_DISPATCH_SECRET?: string;
  SANDBOX_CALLBACK_URL?: string;
}

interface EdgeAppModule {
  app: {
    fetch: (request: Request, env: EdgeEnvLike) => Response | Promise<Response>;
  };
}

interface EdgeHarnessModule {
  createTestContext: () => { db: { close: () => void }; env: EdgeEnvLike };
  seedIdentity: (
    db: { close: () => void },
    handle: string,
    role: EdgeRole,
    token?: string,
    email?: string,
  ) => Promise<{ handle: string; token: string }>;
}

async function loadRealEdge(): Promise<{
  edgeApp: EdgeAppModule['app'];
  createTestContext: EdgeHarnessModule['createTestContext'];
  seedIdentity: EdgeHarnessModule['seedIdentity'];
}> {
  const indexSpecifier = new URL('../../../edge/src/index.ts', import.meta.url).href;
  const harnessSpecifier = new URL('../../../edge/test/harness.ts', import.meta.url).href;
  const [{ app: edgeApp }, { createTestContext, seedIdentity }] = (await Promise.all([
    import(/* @vite-ignore */ indexSpecifier),
    import(/* @vite-ignore */ harnessSpecifier),
  ])) as [EdgeAppModule, EdgeHarnessModule];
  return { edgeApp, createTestContext, seedIdentity };
}

function createEdgeFetch(
  edgeApp: EdgeAppModule['app'],
  env: EdgeEnvLike,
  origin?: string,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const headers = new Headers(init?.headers);
    if (origin) headers.set('origin', origin);
    const request = new Request(parsed.toString(), {
      method: init?.method ?? 'GET',
      headers,
      body: init?.body,
      signal: init?.signal,
    });
    return edgeApp.fetch(request, env);
  }) as unknown as typeof fetch;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for contract condition after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('web <-> edge in-process contract', () => {
  it('reconciles cards, decisions, standards, schedules, presence, messages, and SSE against real edge', async () => {
    const { edgeApp, createTestContext, seedIdentity } = await loadRealEdge();
    const { db, env } = createTestContext();
    env.CORS_ALLOWED_ORIGINS = 'https://board.example.com';

    const owner = await seedIdentity(db, '@owner', 'owner');
    const builder = await seedIdentity(db, '@builder-1', 'builder');

    const ownerClient = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      token: owner.token,
      fetchImpl: createEdgeFetch(edgeApp, env, 'https://board.example.com'),
    });

    const builderClient = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      token: builder.token,
      fetchImpl: createEdgeFetch(edgeApp, env, 'https://board.example.com'),
    });

    const health = await ownerClient.checkHealth();
    expect(health).toEqual({ ok: true, service: 'snxwboard-edge' });

    const reviewCard = await ownerClient.createCard({
      title: 'Implement cursor replay',
      summary: 'Replay unread messages from D1',
      status: 'review',
      assignee_handle: '@builder-1',
      lease_agent: '@builder-1',
    });
    expect(reviewCard.status).toBe('needs_you');
    expect(reviewCard.edge_status).toBe('review');
    expect(reviewCard.lease_agent).toBe('@builder-1');

    const blockedCard = await ownerClient.createCard({
      title: 'Investigate lock contention',
      status: 'blocked',
      assignee_handle: '@builder-1',
    });
    expect(blockedCard.status).toBe('blocked');
    expect(blockedCard.edge_status).toBe('blocked');

    const listedCards = await ownerClient.getCards();
    expect(listedCards.map((c) => c.id)).toContain(reviewCard.id);
    expect(listedCards.map((c) => c.id)).toContain(blockedCard.id);

    const reviseRes = await ownerClient.decideCard(
      reviewCard.id,
      buildDecisionPayload(
        'revise',
        'Always verify Last-Event-ID is a non-negative integer.',
        true,
        'Validate Last-Event-ID cursors',
      ),
    );
    expect(reviseRes.card.status).toBe('ready');
    expect(reviseRes.card.edge_status).toBe('todo');
    expect(reviseRes.card.lease_agent).toBeNull();
    expect(reviseRes.message?.status).toBe('unread');
    expect(reviseRes.promoted_standard?.title).toBe('Validate Last-Event-ID cursors');
    expect(reviseRes.promoted_standard?.source_card_id).toBe(reviewCard.id);

    const approveRes = await ownerClient.decideCard(
      reviewCard.id,
      buildDecisionPayload('approve'),
    );
    expect(approveRes.card.status).toBe('shipped');
    expect(approveRes.card.edge_status).toBe('done');

    const revertRes = await ownerClient.decideCard(
      blockedCard.id,
      buildDecisionPayload('revert'),
    );
    expect(revertRes.card.status).toBe('ready');
    expect(revertRes.card.edge_status).toBe('ready');

    const createdStd = await ownerClient.createStandard({
      title: 'Use explicit CORS allowlists',
      category: 'security',
      body: 'Never return Access-Control-Allow-Origin: * with credentials.',
    });
    expect(createdStd.tags).toEqual(['security']);
    expect(createdStd.category).toBe('security');

    await expect(
      builderClient.createStandard({
        title: 'Builder rule',
        category: 'security',
        body: 'Should be rejected with 403.',
      }),
    ).rejects.toMatchObject({ status: 403 });

    const snoozedCard = await ownerClient.snoozeCard(blockedCard.id, 120).catch((err) => err);
    expect((snoozedCard as { status: number }).status).toBe(409);

    const reviewCard2 = await ownerClient.createCard({
      title: 'Snoozable review card',
      status: 'review',
      lease_agent: '@builder-1',
    });
    const snoozedOk = await ownerClient.snoozeCard(reviewCard2.id, 120);
    expect(snoozedOk.snoozed_until).toBeTruthy();
    const unsnoozedOk = await ownerClient.snoozeCard(reviewCard2.id, null);
    expect(unsnoozedOk.snoozed_until).toBeNull();

    const standards = await ownerClient.getStandards('CORS');
    expect(standards.some((s) => s.id === createdStd.id)).toBe(true);

    const createdSchedule = await ownerClient.createSchedule({
      name: 'Morning test sweep',
      cron: '30 6 * * 1-5',
      to_handle: '@builder-1',
      command: '/test',
      body: 'Run full test suite and report to @owner.',
    });
    expect(createdSchedule.cron).toBe('30 6 * * 1-5');
    expect(createdSchedule.enabled).toBe(true);
    expect(createdSchedule.to_handle).toBe('@builder-1');
    expect(createdSchedule.next_run_at).toBeTruthy();

    const schedules = await ownerClient.getSchedules();
    expect(schedules.some((s) => s.id === createdSchedule.id)).toBe(true);
    await ownerClient.deleteSchedule(createdSchedule.id);
    const schedulesAfterDelete = await ownerClient.getSchedules();
    expect(schedulesAfterDelete.some((s) => s.id === createdSchedule.id)).toBe(false);

    const publishedPresence = await builderClient.publishPresence({
      machine_id: 'builder-node-01',
      status: 'waiting_for_you',
      repo: 'example/control-plane',
      branch: 'feat/web-app',
      active_card_id: reviewCard.id,
    });
    expect(publishedPresence.status).toBe('waiting');
    expect(publishedPresence.handle).toBe('@builder-1');

    const presenceList = await ownerClient.getPresence();
    expect(presenceList).toHaveLength(1);
    expect(presenceList[0]?.machine_name).toBe('builder-node-01');
    expect(presenceList[0]?.status).toBe('waiting');

    const replayMsg = await builderClient.postMessage({
      card_id: reviewCard.id,
      from_handle: '@builder-1',
      to_handle: '@owner',
      body: 'Unread message before SSE connect',
    });
    expect(replayMsg.seq).toBeGreaterThan(0);

    const sseEvents: SSEEvent[] = [];
    let connected = false;
    const sub = ownerClient.subscribeInboxStream({
      handle: '@owner',
      maxRetries: 0,
      onStatusChange: (status) => {
        if (status === 'connected') connected = true;
      },
      onEvent: (evt) => {
        sseEvents.push(evt);
      },
    });

    try {
      await waitForCondition(() => connected && sseEvents.some((e) => e.event === 'message'));

      const liveCard = await ownerClient.createCard({
        title: 'Live SSE card update',
        status: 'running',
        assignee_handle: '@builder-1',
      });

      await builderClient.publishPresence({
        machine_id: 'builder-node-01',
        status: 'running',
        active_card_id: liveCard.id,
      });

      const liveMsg = await builderClient.postMessage({
        card_id: liveCard.id,
        from_handle: '@builder-1',
        to_handle: '@owner',
        command: '/review',
        body: 'Live SSE message frame',
      });

      await waitForCondition(
        () =>
          sseEvents.some((e) => e.event === 'card') &&
          sseEvents.some((e) => e.event === 'presence') &&
          sseEvents.filter((e) => e.event === 'message').length >= 2,
      );

      const cardEvt = sseEvents.find((e) => e.event === 'card')!;
      const mappedLiveCard = mapEdgeCard(JSON.parse(cardEvt.data) as RawCardInput);
      expect(mappedLiveCard.id).toBe(liveCard.id);
      expect(mappedLiveCard.status).toBe('running');

      const presenceEvt = sseEvents.find((e) => e.event === 'presence')!;
      const mappedLivePresence = mapEdgePresence(JSON.parse(presenceEvt.data) as RawPresenceInput);
      expect(mappedLivePresence.handle).toBe('@builder-1');
      expect(mappedLivePresence.status).toBe('running');

      const msgEvts = sseEvents.filter((e) => e.event === 'message');
      const mappedMsgs = msgEvts.map((e) => mapEdgeMessage(JSON.parse(e.data) as RawMessageInput));
      expect(mappedMsgs.map((m) => m.id)).toContain(replayMsg.id);
      expect(mappedMsgs.map((m) => m.id)).toContain(liveMsg.id);

      const cursor = sub.getLastEventId();
      expect(cursor).toBe(String(liveMsg.seq));

      const acked = await ownerClient.ackMessage(liveMsg.id, 'done');
      expect(acked).toEqual({ id: liveMsg.id, status: 'done' });
    } finally {
      sub.close();
      db.close();
    }
  });

  it('reconciles ops, factory, github webhook, ship matrix, projects, card patch, notes, templates, work logs, standup, and search', async () => {
    const { edgeApp, createTestContext, seedIdentity } = await loadRealEdge();
    const { db, env } = createTestContext();
    env.CORS_ALLOWED_ORIGINS = 'https://board.example.com';
    env.OPS_INGEST_SECRET = 'test-ops-secret-contract';
    env.GITHUB_WEBHOOK_SECRET = 'test-gh-secret-contract';

    const owner = await seedIdentity(db, '@owner', 'owner');
    const edgeFetch = createEdgeFetch(edgeApp, env, 'https://board.example.com');
    const client = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      token: owner.token,
      fetchImpl: edgeFetch,
    });

    try {
      const proj = await client.createProject({
        name: 'Contract API',
        repo: 'acme/control',
        color: '#3D6BFF',
      });
      expect(proj.counts.total).toBe(0);

      const card = await client.createCard({
        title: 'Wire consolidated cockpit',
        status: 'todo',
        project_id: proj.id,
        priority: 'high',
        labels: ['cockpit'],
        due_date: '2026-12-24',
        estimated_minutes: 90,
      });
      expect(card.project_id).toBe(proj.id);
      expect(card.priority).toBe('high');

      const patched = await client.patchCard(card.id, {
        status: 'ready',
        version: card.version,
      });
      expect(patched.edge_status).toBe('ready');
      expect(patched.version).toBe(card.version + 1);

      const note = await client.createNote({
        title: 'Deploy checklist',
        body: 'Verify health and webhook signatures.',
        project_id: proj.id,
        tags: ['runbook'],
        pinned: true,
      });
      expect(note.pinned).toBe(true);
      const updatedNote = await client.updateNote(note.id, { pinned: false });
      expect(updatedNote.pinned).toBe(false);

      const tpl = await client.createTemplate({
        name: 'Bug triage',
        description: 'Reproduce and fix.',
        default_status: 'ready',
        default_priority: 'high',
        default_labels: ['bug'],
        checklist: ['Write test', 'Ship fix'],
      });
      expect(tpl.checklist).toEqual(['Write test', 'Ship fix']);

      const log = await client.createWorkLog({
        card_id: card.id,
        project_id: proj.id,
        duration_sec: 1800,
        note: 'Contract integration run',
      });
      const logsRes = await client.getWorkLogs({ project_id: proj.id });
      expect(logsRes.total_seconds).toBe(1800);
      await client.deleteWorkLog(log.id);

      const tracked = await client.upsertShipRepo({
        repo: 'acme/control',
        product: 'Control Plane',
        deploy_target: 'workers-edge',
      });
      expect(tracked.repo).toBe('acme/control');

      const ghBody = JSON.stringify({
        action: 'opened',
        repository: { full_name: 'acme/control', default_branch: 'main' },
        pull_request: {
          number: 7,
          title: 'Open contract PR',
          merged: false,
          html_url: 'https://github.com/acme/control/pull/7',
          head: { ref: 'feat/contract' },
        },
      });
      const ghKey = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(env.GITHUB_WEBHOOK_SECRET),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      );
      const sigBuf = await crypto.subtle.sign('HMAC', ghKey, new TextEncoder().encode(ghBody));
      const sigHex = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, '0')).join('');
      const ghRes = await edgeFetch('https://api.example.com/api/webhooks/github', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'x-github-delivery': 'contract-deliv-7',
          'x-hub-signature-256': `sha256=${sigHex}`,
        },
        body: ghBody,
      });
      expect(ghRes.status).toBe(200);

      const [opsEvents, factory, ship, standup, search, audit] = await Promise.all([
        client.getOpsEvents({ limit: 20 }),
        client.getOpsSummary(24),
        client.getShipStatus(),
        client.getStandup(24),
        client.searchWorkspace('Contract'),
        client.getAuditEvents({ limit: 20 }),
      ]);
      expect(opsEvents.length).toBeGreaterThan(0);
      expect(factory?.stages).toHaveLength(6);
      expect(ship.repos.some((r) => r.repo === 'acme/control')).toBe(true);
      expect(standup?.markdown).toContain('# Standup');
      expect(search.projects.some((p) => p.id === proj.id)).toBe(true);
      expect(audit.length).toBeGreaterThan(0);

      await client.deleteTemplate(tpl.id);
      await client.deleteNote(note.id);
      await client.deleteShipRepo('acme/control');
      await client.deleteProject(proj.id);
    } finally {
      db.close();
    }
  });

  it('reconciles sandbox runs and URL clipping, including SSE frames', async () => {
    const { edgeApp, createTestContext, seedIdentity } = await loadRealEdge();
    const { db, env } = createTestContext();
    const owner = await seedIdentity(db, '@owner', 'owner');
    const client = new SnxwBoardClient({
      baseUrl: 'https://api.example.com',
      token: owner.token,
      fetchImpl: createEdgeFetch(edgeApp, env),
    });
    const paragraph =
      'The time limit matters as much as the size limit. Without it, a quiet period would leave rows sitting in memory, and a restart would lose them. With it, the longest delay any reader can notice is shorter than a single animation frame on a slow display.';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).startsWith('https://sandbox.example.com/')
          ? Response.json({ ok: true, sandbox_id: 'sbx_contract' }, { status: 202 })
          : new Response(
              `<html><head><title>Batching writes</title></head><body><article><h1>Batching writes</h1>${`<p>${paragraph}</p>`.repeat(6)}</article></body></html>`,
              { headers: { 'content-type': 'text/html' } },
            ),
      ),
    );

    const events: SSEEvent[] = [];
    let connected = false;
    const sub = client.subscribeInboxStream({
      handle: '@owner',
      maxRetries: 0,
      onStatusChange: (status) => {
        if (status === 'connected') connected = true;
      },
      onEvent: (evt) => events.push(evt),
    });

    try {
      await waitForCondition(() => connected);
      const card = await client.createCard({ title: 'Sandbox contract', status: 'ready' });
      await expect(client.dispatchCard(card.id, { tier: 'heavy' })).rejects.toMatchObject({
        status: 501,
      });

      env.SANDBOX_DISPATCH_URL = 'https://sandbox.example.com';
      env.SANDBOX_DISPATCH_SECRET = 'test-sandbox-secret-contract';
      env.SANDBOX_CALLBACK_URL = 'https://api.example.com/v1/sandbox/callback';
      const dispatched = await client.dispatchCard(card.id, {
        tier: 'heavy',
        agent: 'codex',
        repo: 'acme/control',
      });
      expect(dispatched.run).toMatchObject({ status: 'running', vcpu: 8, memory_mib: 24576 });
      expect(dispatched.card.status).toBe('running');
      expect((await client.listRuns({ card_id: card.id })).map((r) => r.id)).toEqual([
        dispatched.run.id,
      ]);

      const stopped = await client.stopRun(dispatched.run.id);
      expect(stopped.run.status).toBe('stopped');
      expect(stopped.card?.edge_status).toBe('ready');

      const clip = await client.clipNote({ url: 'https://example.com/post', tags: ['perf'] });
      expect(clip.note.pinned).toBe(false);
      expect(clip.note.tags_list).toEqual(['web-clip', 'perf']);
      expect(clip.note.body).toContain('Source: https://example.com/post');
      expect((await client.getNotes()).map((n) => n.id)).toEqual([clip.note.id]);

      const refused = await client.clipNote({ url: 'http://example.com' }).catch((err) => err);
      expect(getApiErrorMessage(refused)).toContain('https://');

      await waitForCondition(
        () =>
          events.filter((e) => e.event === 'sandbox_run').length === 2 &&
          events.some((e) => e.event === 'note'),
      );
    } finally {
      sub.close();
      db.close();
    }
  });

  it('reconciles company tasks, presets, backup, team access and sign-in against real edge', async () => {
    const { edgeApp, createTestContext, seedIdentity } = await loadRealEdge();
    const { db, env } = createTestContext();
    const owner = await seedIdentity(db, '@owner', 'owner');
    const clientFor = (token?: string) =>
      new SnxwBoardClient({ baseUrl: 'https://api.example.com', token, fetchImpl: createEdgeFetch(edgeApp, env) });
    const admin = clientFor(owner.token);

    await admin.createCompany('Example Store');
    await admin.createTaskPerson('Asha');
    const company = (await admin.getCompanyTasks()).companies[0]!;
    const task = await admin.createCompanyTask({
      ...BLANK_TASK,
      title: 'File the return',
      company_id: company.id,
      owner: 'Asha',
      due_date: '2026-12-31',
      repeat_rule: 'monthly',
      steps: [{ text: 'Match invoices', done: false }],
    });
    const test = await admin.createCompanyTask({ ...BLANK_TASK, title: 'Test login', kind: 'test', owner: 'Asha' });
    await admin.createCompanyTask({ ...BLANK_TASK, title: 'Private' });
    expect(await admin.addCompliancePresets({ company_id: company.id, owner: null, presets: ['gstr1'] })).toEqual({
      added: 1,
      skipped: 0,
    });

    const { invite } = await admin.setTeamAccess('Asha', 'mine');
    const asha = clientFor(await clientFor().acceptInvite(invite!.code));
    expect(await asha.getMe()).toEqual({ handle: '@asha', role: 'builder', board_view: 'mine', person: 'Asha' });
    expect((await asha.getCompanyTasks()).tasks.map((item) => item.title).sort()).toEqual(['File the return', 'Test login']);
    const change = await asha.updateCompanyTask(task.id, { stage: 'done' });
    expect(change.next_task).toMatchObject({ due_date: '2027-01-31', stage: 'todo' });
    expect((await asha.updateCompanyTask(task.id, { stage: 'todo' })).removed_task_id).toBe(change.next_task!.id);
    expect((await asha.recordTestResult(test.id, false, 'Broken')).task.stage).toBe('blocked');
    expect((await asha.getCompanyTaskUpdates(test.id))[0]?.body).toBe('Test failed: Broken');
    await expect(asha.getCards()).rejects.toMatchObject({ status: 403 });
    await expect(asha.getTeam()).rejects.toMatchObject({ status: 403 });

    expect((await admin.getTeam())[0]).toMatchObject({ person: 'Asha', status: 'active', board_view: 'mine' });
    await admin.deleteCompanyTask(test.id);
    expect((await admin.restoreCompanyTask(test.id)).id).toBe(test.id);
    const backup = await admin.exportCompanyTasks();
    for (const part of splitBackup(backup)) await admin.importCompanyTasks(part);
    expect((await admin.exportCompanyTasks()).tasks).toEqual(backup.tasks);

    await asha.signOut();
    await expect(asha.getMe()).rejects.toMatchObject({ status: 401 });
    expect((await admin.createSignInLink('Asha')).code).toBeTruthy();
    db.close();
  });
});

it('writes all four enterprise sections and reads the D1 overview, company and sheet export', async () => {
  const { edgeApp, createTestContext, seedIdentity } = await loadRealEdge();
  const { db, env } = createTestContext();
  let sub: { close: () => void } | undefined;
  try {
    const { token } = await seedIdentity(db, '@test-owner', 'owner');
    const client = new SnxwBoardClient({
      baseUrl: 'https://api.example.com', token, fetchImpl: createEdgeFetch(edgeApp, env),
    });
    const slug = 'snxwboard';
    const updates: string[] = [];
    let connected = false;
    sub = client.subscribeInboxStream({
      handle: '@test-owner',
      maxRetries: 0,
      onStatusChange: (status) => { connected = status === 'connected'; },
      onEvent: (evt) => {
        if (evt.event === 'enterprise_update') updates.push(JSON.parse(evt.data).section);
      },
    });
    await waitForCondition(() => connected);
    expect((await client.getMe()).role).toBe('owner');
    expect((await client.recordEnterpriseHealth(slug, { uptime_status: 'up' })).uptime_status).toBe('up');
    expect((await client.upsertEnterpriseWork(slug, { title: 'Example', status: 'blocked' })).title).toBe('Example');
    expect((await client.upsertEnterpriseFact(slug, { title: 'Decide', kind: 'open_question' })).status).toBe('pending_owner');
    expect((await client.upsertEnterpriseKpi(slug, { active_tenants: 4 })).active_tenants).toBe(4);
    expect((await client.getEnterpriseCompany(slug)).work_items).toHaveLength(1);
    expect((await client.getEnterpriseOverview()).totals).toMatchObject({
      total_companies: 23, total_blocked_work: 1, total_open_questions: 1, total_active_tenants: 4,
    });
    expect((await client.getEnterpriseSheetExport()).company_tabs).toHaveLength(23);
    await waitForCondition(() => updates.length === 4);
    expect(updates).toEqual(['health', 'work', 'facts', 'kpis']);
  } finally {
    sub?.close();
    db.close();
  }
});
