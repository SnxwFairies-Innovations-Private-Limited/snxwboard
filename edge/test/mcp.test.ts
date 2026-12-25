import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { call, createTestContext, seedIdentity } from "./harness";
import type { Env } from "../src/types";

interface RpcEnvelope {
  jsonrpc: string;
  id: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

async function rpc(
  env: Env,
  token: string | undefined,
  payload: unknown,
): Promise<{ status: number; body: RpcEnvelope | RpcEnvelope[] | null }> {
  const response = await call(app, env, "/mcp", { method: "POST", token, body: payload });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as RpcEnvelope | RpcEnvelope[]) : null };
}

async function callTool(
  env: Env,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ status: number; body: RpcEnvelope }> {
  const result = await rpc(env, token, {
    jsonrpc: "2.0",
    id: `call-${name}`,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return { status: result.status, body: result.body as RpcEnvelope };
}

describe("MCP", () => {
  it("requires authentication", async () => {
    const { env } = createTestContext();
    const response = await call(app, env, "/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "ping" } });
    expect(response.status).toBe(401);
  });

  it("initializes, lists tools and lists the standards resource", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");

    const init = await rpc(env, owner.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test" } },
    });
    expect(init.status).toBe(200);
    expect((init.body as RpcEnvelope).result?.protocolVersion).toBe("2025-06-18");

    const notification = await rpc(env, owner.token, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notification.status).toBe(202);
    expect(notification.body).toBeNull();

    const tools = await rpc(env, owner.token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(tools.status).toBe(200);
    const names = ((tools.body as RpcEnvelope).result?.tools as Array<{ name: string }>).map((tool) => tool.name);
    expect(names).toEqual([
      "whats_running",
      "claim_lease",
      "post_message",
      "submit_result",
      "read_standards",
      "report_ops_event",
      "list_ops_events",
      "get_factory_summary",
      "list_projects",
      "search_workspace",
      "dispatch_card",
      "list_runs",
      "stop_run",
      "clip_url",
      "list_company_tasks",
      "create_company_task",
      "update_company_task",
      "snxw_enterprise_overview",
      "snxw_upsert_company_health",
      "snxw_upsert_work_item",
      "snxw_record_fact_decision",
      "snxw_upsert_company_kpi",
    ]);

    const resources = await rpc(env, owner.token, { jsonrpc: "2.0", id: 3, method: "resources/list" });
    const uris = ((resources.body as RpcEnvelope).result?.resources as Array<{ uri: string }>).map((r) => r.uri);
    expect(uris).toEqual(["snxw://standards"]);

    const read = await rpc(env, owner.token, {
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: "snxw://standards" },
    });
    const contents = (read.body as RpcEnvelope).result?.contents as Array<{ uri: string; text: string }>;
    expect(contents[0].uri).toBe("snxw://standards");
    expect(JSON.parse(contents[0].text)).toEqual({ standards: [] });
  });

  it("claims a lease with an optimistic version check and returns 409 on conflict", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const first = await seedIdentity(db, "@builder-one", "builder");
    const second = await seedIdentity(db, "@builder-two", "builder");

    const created = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Lease me", status: "ready" },
    });
    expect(created.status).toBe(200);
    const card = ((await created.json()) as { card: { id: string; version: number } }).card;

    const claim = await callTool(env, first.token, "claim_lease", {
      card_id: card.id,
      version: card.version,
    });
    expect(claim.status).toBe(200);
    const claimResult = claim.body.result as {
      structuredContent: { version: number; card: { lease_agent: string; status: string } };
    };
    expect(claimResult.structuredContent.version).toBe(2);
    expect(claimResult.structuredContent.card.lease_agent).toBe("@builder-one");
    expect(claimResult.structuredContent.card.status).toBe("running");

    const stale = await callTool(env, second.token, "claim_lease", {
      card_id: card.id,
      version: card.version,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe(-32009);
    expect(stale.body.error?.data?.status).toBe(409);

    const held = await callTool(env, second.token, "claim_lease", {
      card_id: card.id,
      version: 2,
    });
    expect(held.status).toBe(409);

    const renewed = await callTool(env, first.token, "claim_lease", {
      card_id: card.id,
      version: 2,
      ttl_seconds: 60,
    });
    expect(renewed.status).toBe(200);
    expect((renewed.body.result as { structuredContent: { version: number } }).structuredContent.version).toBe(3);

    const audits = db.query<{ action: string }>(
      "SELECT action FROM audit_events WHERE subject = ? AND action = 'card.lease_claim'",
      card.id,
    );
    expect(audits).toHaveLength(2);
  });

  it("lets another builder claim after the lease expires", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const first = await seedIdentity(db, "@builder-one", "builder");
    const second = await seedIdentity(db, "@builder-two", "builder");

    const created = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Expiring lease", status: "ready" },
    });
    const card = ((await created.json()) as { card: { id: string; version: number } }).card;
    expect((await callTool(env, first.token, "claim_lease", { card_id: card.id, version: 1 })).status).toBe(200);

    db.db
      .prepare("UPDATE cards SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", card.id);

    const takeover = await callTool(env, second.token, "claim_lease", { card_id: card.id, version: 2 });
    expect(takeover.status).toBe(200);
    expect(
      (takeover.body.result as { structuredContent: { card: { lease_agent: string } } }).structuredContent.card
        .lease_agent,
    ).toBe("@builder-two");
  });

  it("posts a message and rejects a spoofed sender", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");
    await seedIdentity(db, "@target", "builder");

    const posted = await callTool(env, owner.token, "post_message", {
      to_handle: "@target",
      body: "hello from mcp",
    });
    expect(posted.status).toBe(200);
    const message = (posted.body.result as { structuredContent: { id: string; status: string } })
      .structuredContent;
    expect(message.status).toBe("unread");
    expect(db.one("SELECT id FROM messages WHERE id = ?", message.id)).toBeTruthy();

    const spoofed = await callTool(env, builder.token, "post_message", {
      from_handle: "@owner",
      to_handle: "@target",
      body: "not mine",
    });
    expect(spoofed.status).toBe(403);
  });

  it("submits a result back to the card creator and audits it", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");

    const created = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Result card", status: "running", lease_agent: "@builder" },
    });
    const card = ((await created.json()) as { card: { id: string; version: number } }).card;

    const result = await callTool(env, builder.token, "submit_result", {
      card_id: card.id,
      summary: "Implemented and tested",
      version: card.version,
    });
    expect(result.status).toBe(200);
    const structured = (result.body.result as {
      structuredContent: { card: { status: string; version: number }; message: { id: string } | null };
    }).structuredContent;
    expect(structured.card.status).toBe("review");
    expect(structured.card.version).toBe(2);
    expect(structured.message).not.toBeNull();

    const message = db.one<{ to_handle: string; body: string; command: string }>(
      "SELECT to_handle, body, command FROM messages WHERE id = ?",
      structured.message!.id,
    );
    expect(message).toEqual({
      to_handle: "@owner",
      body: "Implemented and tested",
      command: "submit_result",
    });
    expect(
      db.one("SELECT id FROM audit_events WHERE subject = ? AND action = 'card.submit_result'", card.id),
    ).toBeTruthy();
  });

  it("reports running work and unread counts", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");

    await call(app, env, "/v1/presence", {
      method: "POST",
      token: builder.token,
      body: { machine_id: "m1", status: "running", repo: "repo-a" },
    });
    await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Running card", status: "running" },
    });
    await call(app, env, "/v1/messages", {
      method: "POST",
      token: owner.token,
      body: { from_handle: "@owner", to_handle: "@builder", body: "unread one" },
    });

    const running = await callTool(env, owner.token, "whats_running");
    expect(running.status).toBe(200);
    const data = (running.body.result as {
      structuredContent: {
        presence: Array<{ handle: string }>;
        cards: Array<{ title: string }>;
        unread: Array<{ to_handle: string; unread: number }>;
        wip_cap: { active_needs_you: number; max_needs_you: number; paused: boolean };
      };
    }).structuredContent;
    expect(data.presence[0].handle).toBe("@builder");
    expect(data.cards.map((c) => c.title)).toContain("Running card");
    expect(data.unread).toEqual([{ to_handle: "@builder", unread: 1 }]);
    expect(data.wip_cap).toEqual({ active_needs_you: 0, max_needs_you: 5, paused: false });
  });

  it("reads standards through the tool", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    await call(app, env, "/v1/standards", {
      method: "POST",
      token: owner.token,
      body: { title: "Review before merge", body: "Always review.", tags: ["process"] },
    });

    const read = await callTool(env, owner.token, "read_standards", { query: "merge" });
    const standards = (read.body.result as {
      structuredContent: { standards: Array<{ title: string }> };
    }).structuredContent.standards;
    expect(standards.map((s) => s.title)).toEqual(["Review before merge"]);
  });

  it("does not resolve tool names through Object.prototype", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    for (const name of ["constructor", "__proto__", "toString"]) {
      const result = await callTool(env, owner.token, name);
      expect(result.body.error?.code).toBe(-32602);
      expect(JSON.stringify(result.body)).not.toContain("OPS_INGEST_SECRET");
    }
  });

  it("rejects an oversized JSON-RPC batch", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const requests = Array.from({ length: 51 }, (_, index) => ({
      jsonrpc: "2.0",
      id: index,
      method: "ping",
    }));
    const result = await rpc(env, owner.token, requests);
    expect(result.status).toBe(413);
    expect((result.body as RpcEnvelope).error?.code).toBe(-32600);
  });

  it("returns JSON-RPC errors for unknown methods and malformed bodies", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");

    const unknown = await rpc(env, owner.token, {
      jsonrpc: "2.0",
      id: 9,
      method: "does/not/exist",
    });
    expect(unknown.status).toBe(200);
    expect((unknown.body as RpcEnvelope).error?.code).toBe(-32601);

    const badTool = await callTool(env, owner.token, "not_a_tool");
    expect(badTool.body.error?.code).toBe(-32602);

    const malformed = await app.request(
      "/mcp",
      {
        method: "POST",
        headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" },
        body: "{not json",
      },
      env,
    );
    expect(malformed.status).toBe(400);
    const malformedBody = (await malformed.json()) as RpcEnvelope;
    expect(malformedBody.error?.code).toBe(-32700);
  });

  it("blocks claim_lease when dependencies are unfinished and unblocks once blocker is done", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");

    const prereqRes = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Prereq", status: "ready" },
    });
    const prereq = ((await prereqRes.json()) as { card: { id: string } }).card;

    const childRes = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Blocked child", status: "ready", blocked_by: [prereq.id] },
    });
    const child = ((await childRes.json()) as { card: { id: string; version: number } }).card;

    const blockedClaim = await callTool(env, builder.token, "claim_lease", {
      card_id: child.id,
      version: child.version,
    });
    expect(blockedClaim.status).toBe(409);
    expect(blockedClaim.body.error?.code).toBe(-32011);
    expect(blockedClaim.body.error?.data?.reason).toBe("blocked_by_dependencies");

    const doneRes = await call(app, env, `/v1/cards/${prereq.id}/decision`, {
      method: "POST",
      token: owner.token,
      body: { action: "approve" },
    });
    expect(doneRes.status).toBe(200);

    const unblockedClaim = await callTool(env, builder.token, "claim_lease", {
      card_id: child.id,
      version: child.version,
    });
    expect(unblockedClaim.status).toBe(200);
  });

  it("enforces MAX_NEEDS_YOU WIP cap on new builder claims while allowing renewals and unpausing on snooze/approve", async () => {
    const { env, db } = createTestContext();
    env.MAX_NEEDS_YOU = "2";
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");

    const rev1Res = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Needs you 1", status: "review", lease_agent: "@builder" },
    });
    const rev1 = ((await rev1Res.json()) as { card: { id: string } }).card;

    await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Needs you 2", status: "review", lease_agent: "@builder" },
    });

    const runningRes = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Already running", status: "running", lease_agent: "@builder" },
    });
    const runningCard = ((await runningRes.json()) as { card: { id: string; version: number } }).card;

    const readyRes = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Queued work", status: "ready" },
    });
    const readyCard = ((await readyRes.json()) as { card: { id: string; version: number } }).card;

    const capped = await callTool(env, builder.token, "claim_lease", {
      card_id: readyCard.id,
      version: readyCard.version,
    });
    expect(capped.status).toBe(409);
    expect(capped.body.error?.code).toBe(-32010);
    expect(capped.body.error?.data?.reason).toBe("needs_you_wip_cap");

    const renewed = await callTool(env, builder.token, "claim_lease", {
      card_id: runningCard.id,
      version: runningCard.version,
    });
    expect(renewed.status).toBe(200);

    const snoozed = await call(app, env, `/v1/cards/${rev1.id}/snooze`, {
      method: "POST",
      token: owner.token,
      body: { duration_minutes: 120 },
    });
    expect(snoozed.status).toBe(200);

    const afterSnooze = await callTool(env, builder.token, "claim_lease", {
      card_id: readyCard.id,
      version: readyCard.version,
    });
    expect(afterSnooze.status).toBe(200);
  });
});
