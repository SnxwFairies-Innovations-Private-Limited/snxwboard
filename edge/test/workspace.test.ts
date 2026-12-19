import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { createTestContext, seedIdentity } from "./harness";

async function mcpCall(env: Parameters<typeof app.request>[2], token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.request(
    "/mcp",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    },
    env,
  );
  return { status: res.status, json: (await res.json()) as { result?: { structuredContent?: Record<string, unknown> }; error?: { code: number } } };
}

describe("workspace consolidation routes & MCP tools", () => {
  it("supports projects, card patching, notes, templates, work logs, standup, search, and audit RBAC", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const observer = await seedIdentity(db, "@viewer", "observer");
    const ownerHeaders = { authorization: `Bearer ${owner.token}`, "content-type": "application/json" };
    const obsHeaders = { authorization: `Bearer ${observer.token}`, "content-type": "application/json" };

    const obsProj = await app.request("/v1/projects", {
      method: "POST",
      headers: obsHeaders,
      body: JSON.stringify({ name: "Denied" }),
    }, env);
    expect(obsProj.status).toBe(403);

    const projRes = await app.request("/v1/projects", {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ name: "Edge API", repo: "acme/edge-api", color: "#3D6BFF", target_date: "2026-12-30" }),
    }, env);
    expect(projRes.status).toBe(200);
    const { project } = (await projRes.json()) as { project: { id: string; slug: string } };
    expect(project.slug).toBe("edge-api");

    const cardRes = await app.request("/v1/cards", {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        title: "Ship D1 search",
        status: "todo",
        project_id: project.id,
        priority: "high",
        labels: ["edge", "search"],
        due_date: "2026-12-25",
        estimated_minutes: 90,
      }),
    }, env);
    expect(cardRes.status).toBe(200);
    const { card } = (await cardRes.json()) as { card: { id: string; version: number; priority: string } };
    expect(card.priority).toBe("high");

    const patchRes = await app.request(`/v1/cards/${card.id}`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ status: "done", priority: "urgent", version: card.version }),
    }, env);
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { card: { status: string; priority: string; version: number } };
    expect(patched.card.status).toBe("done");
    expect(patched.card.priority).toBe("urgent");
    expect(patched.card.version).toBe(card.version + 1);

    const stalePatch = await app.request(`/v1/cards/${card.id}`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ title: "Stale", version: card.version }),
    }, env);
    expect(stalePatch.status).toBe(409);

    const projectsList = await app.request("/v1/projects", { headers: ownerHeaders }, env);
    const projectsJson = (await projectsList.json()) as { projects: Array<{ id: string; counts: { total: number; done: number } }> };
    expect(projectsJson.projects[0]?.counts).toMatchObject({ total: 1, done: 1 });

    const noteRes = await app.request("/v1/notes", {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        project_id: project.id,
        title: "Migration checklist",
        body: "Run D1 migration before deploying Worker.",
        tags: ["runbook", "d1"],
        pinned: true,
      }),
    }, env);
    expect(noteRes.status).toBe(200);
    const { note } = (await noteRes.json()) as { note: { id: string; pinned: number } };
    expect(note.pinned).toBe(1);

    const notePatch = await app.request(`/v1/notes/${note.id}`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({ pinned: false }),
    }, env);
    expect(((await notePatch.json()) as { note: { pinned: number } }).note.pinned).toBe(0);

    const tplRes = await app.request("/v1/templates", {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        name: "Release gate",
        description: "Pre-release verification",
        default_status: "ready",
        default_priority: "high",
        default_labels: ["release"],
        checklist: ["Run tests", "Check health"],
      }),
    }, env);
    expect(tplRes.status).toBe(200);
    const { template } = (await tplRes.json()) as { template: { id: string; checklist: string[] } };
    expect(template.checklist).toEqual(["Run tests", "Check health"]);

    const logRes = await app.request("/v1/work-logs", {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ card_id: card.id, project_id: project.id, duration_sec: 1800, note: "Implemented search" }),
    }, env);
    expect(logRes.status).toBe(200);

    const standupRes = await app.request("/v1/standup?window_hours=24", { headers: ownerHeaders }, env);
    expect(standupRes.status).toBe(200);
    const standupJson = (await standupRes.json()) as {
      standup: { shipped: unknown[]; logged_seconds: number; markdown: string };
    };
    expect(standupJson.standup.shipped).toHaveLength(1);
    expect(standupJson.standup.logged_seconds).toBe(1800);
    expect(standupJson.standup.markdown).toContain("Ship D1 search");

    const shipPut = await app.request("/v1/ship/repos", {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({ repo: "acme/docs-site", product: "Docs", deploy_target: "cf-workers" }),
    }, env);
    expect(shipPut.status).toBe(200);

    const shipList = await app.request("/v1/ship", { headers: ownerHeaders }, env);
    const shipJson = (await shipList.json()) as { counts: { never_synced: number } };
    expect(shipJson.counts.never_synced).toBe(1);

    const searchRes = await app.request("/v1/search?q=migration", { headers: ownerHeaders }, env);
    const searchJson = (await searchRes.json()) as { results: { notes: Array<{ title: string }> } };
    expect(searchJson.results.notes[0]?.title).toBe("Migration checklist");

    const auditDenied = await app.request("/v1/audit", { headers: obsHeaders }, env);
    expect(auditDenied.status).toBe(403);
    const auditOk = await app.request("/v1/audit", { headers: ownerHeaders }, env);
    expect(auditOk.status).toBe(200);
    const auditJson = (await auditOk.json()) as { audit_events: Array<{ action: string }> };
    expect(auditJson.audit_events.length).toBeGreaterThanOrEqual(2);

    const reportRes = await mcpCall(env, owner.token, "report_ops_event", {
      kind: "blocked",
      title: "Waiting on test fixture",
      repo: "acme/edge-api",
    });
    expect(reportRes.status).toBe(200);
    expect(reportRes.json.result?.structuredContent?.type).toBe("blocked");

    const obsReport = await mcpCall(env, observer.token, "report_ops_event", {
      kind: "info",
      title: "Should fail",
    });
    expect(obsReport.status).toBe(403);

    const eventsTool = await mcpCall(env, owner.token, "list_ops_events", { unresolved: true });
    expect((eventsTool.json.result?.structuredContent?.events as unknown[]).length).toBe(1);

    const factoryTool = await mcpCall(env, owner.token, "get_factory_summary", { window_hours: 24 });
    expect(factoryTool.json.result?.structuredContent?.summary).toBeTruthy();

    const projectsTool = await mcpCall(env, owner.token, "list_projects");
    expect((projectsTool.json.result?.structuredContent?.projects as unknown[]).length).toBe(1);

    const searchTool = await mcpCall(env, owner.token, "search_workspace", { query: "Ship D1" });
    const searchToolCards = ((searchTool.json.result?.structuredContent?.results as { cards: unknown[] }).cards);
    expect(searchToolCards).toHaveLength(1);

    const delProj = await app.request(`/v1/projects/${project.id}`, { method: "DELETE", headers: ownerHeaders }, env);
    expect(delProj.status).toBe(200);
    expect(db.one<{ project_id: string | null }>("SELECT project_id FROM cards WHERE id = ?", card.id)?.project_id).toBeNull();

    const delTpl = await app.request(`/v1/templates/${template.id}`, { method: "DELETE", headers: ownerHeaders }, env);
    expect(delTpl.status).toBe(200);
    const delNote = await app.request(`/v1/notes/${note.id}`, { method: "DELETE", headers: ownerHeaders }, env);
    expect(delNote.status).toBe(200);
    const delShip = await app.request("/v1/ship/repos/acme%2Fdocs-site", { method: "DELETE", headers: ownerHeaders }, env);
    expect(delShip.status).toBe(200);
  });
});
