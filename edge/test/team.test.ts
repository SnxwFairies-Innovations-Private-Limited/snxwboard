import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { call, closeSse, createTestContext, readSse, seedIdentity } from "./harness";

interface Invite {
  code: string;
}
interface AccessResult {
  member: { person: string; handle: string; board_view: string; status: string } | null;
  invite: Invite | null;
}
interface BoardTask {
  id: string;
  title: string;
  owner: string | null;
  stage: string;
  last_update: string | null;
}

async function setup() {
  const context = createTestContext();
  const owner = await seedIdentity(context.db, "@owner", "owner");
  const builder = await seedIdentity(context.db, "@builder", "builder");
  const send = async <T>(method: string, path: string, body?: unknown, token: string | undefined = owner.token) => {
    const res = await call(app, context.env, path, { method, token, body });
    return { status: res.status, json: (await res.json()) as T & { error?: { code: string } } };
  };
  const accept = (code: string) =>
    call(app, context.env, "/v1/invites/accept", { method: "POST", body: { code } }).then(async (res) => ({
      status: res.status,
      json: (await res.json()) as { token: string },
    }));
  const join = async (person: string, view: string) => {
    await send("POST", "/v1/people", { name: person });
    const { json } = await send<AccessResult>("POST", "/v1/team", { person, view });
    return { member: json.member!, token: (await accept(json.invite!.code)).json.token };
  };
  const addTask = async (body: Record<string, unknown>) =>
    (await send<{ task: BoardTask }>("POST", "/v1/tasks", body)).json.task;
  return { ...context, owner, builder, send, accept, join, addTask };
}

describe("team access", () => {
  it("signs a person in with a one-time link and stores only hashes", async () => {
    const { env, send, accept, db } = await setup();
    expect((await send("POST", "/v1/team", { person: "Asha", view: "mine" })).status).toBe(404);
    await send("POST", "/v1/people", { name: "Asha" });
    const created = await send<AccessResult>("POST", "/v1/team", { person: "Asha", view: "mine" });
    expect(created.json.member).toMatchObject({ handle: "@asha", board_view: "mine", status: "invited" });
    const { code } = created.json.invite!;
    const check = () => call(app, env, "/v1/invites/check", { method: "POST", body: { code } });
    expect(await (await check()).json()).toEqual({ person: "Asha" });

    const first = await accept(code);
    expect(first.status).toBe(200);
    expect((await accept(code)).status).toBe(404);
    expect((await check()).status).toBe(404);
    expect((await accept("wrong")).status).toBe(404);
    const me = await send("GET", "/v1/me", undefined, first.json.token);
    expect(me.json).toEqual({ handle: "@asha", role: "builder", board_view: "mine", person: "Asha" });
    const stored = JSON.stringify([
      db.query("SELECT * FROM identity_sessions"),
      db.query("SELECT * FROM audit_events"),
    ]);
    expect(stored).not.toContain(first.json.token);
    expect(stored).not.toContain(code);

    expect((await send("POST", "/v1/me/sign-out", {}, first.json.token)).status).toBe(200);
    expect((await send("GET", "/v1/me", undefined, first.json.token)).status).toBe(401);
  });

  it("replaces an unused link, and refuses expired links and sessions", async () => {
    const { send, accept, db } = await setup();
    await send("POST", "/v1/people", { name: "Asha" });
    const old = (await send<AccessResult>("POST", "/v1/team", { person: "Asha", view: "mine" })).json.invite!;
    const fresh = (await send<{ invite: Invite }>("POST", "/v1/team/link", { person: "Asha" })).json.invite;
    expect((await accept(old.code)).status).toBe(404);
    db.db.exec("UPDATE identity_invites SET expires_at = '2020-01-01T00:00:00.000Z'");
    expect((await accept(fresh.code)).status).toBe(404);

    const again = (await send<{ invite: Invite }>("POST", "/v1/team/link", { person: "Asha" })).json.invite;
    const { token } = (await accept(again.code)).json;
    db.db.exec("UPDATE identity_sessions SET expires_at = '2020-01-01T00:00:00.000Z'");
    expect((await send("GET", "/v1/me", undefined, token)).status).toBe(401);
  });

  it("hides the software side from limited views", async () => {
    const { send, join } = await setup();
    for (const [person, view] of [["Asha", "mine"], ["Bharat", "company"]]) {
      const { token } = await join(person, view);
      for (const path of ["/v1/cards", "/v1/ops/events", "/v1/ship", "/v1/projects", "/v1/notes", "/v1/search?q=a", "/v1/presence", "/v1/standards", "/v1/runs", "/v1/team"]) {
        expect((await send("GET", path, undefined, token)).status, `${view} ${path}`).toBe(403);
      }
      const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
      expect((await send("POST", "/mcp", rpc, token)).status).toBe(403);
      expect((await send("GET", "/v1/tasks", undefined, token)).status).toBe(200);
    }
    const { token } = await join("Dev", "full");
    expect((await send("GET", "/v1/ship", undefined, token)).status).toBe(200);
    expect((await send("GET", "/v1/team", undefined, token)).status).toBe(403);
  });

  it("limits 'mine' to progress on the person's own tasks", async () => {
    const { send, join, addTask } = await setup();
    const { token } = await join("Asha", "mine");
    const own = await addTask({ title: "Mine", owner: "Asha" });
    const other = await addTask({ title: "Secret", owner: "Bharat" });
    const loose = await addTask({ title: "Nobody" });

    const board = await send<{ tasks: BoardTask[]; people: string[] }>("GET", "/v1/tasks", undefined, token);
    expect(board.json.tasks.map((t) => t.title)).toEqual(["Mine"]);
    expect(board.json.people).toEqual(["Asha"]);
    for (const task of [other, loose]) {
      expect((await send("PATCH", `/v1/tasks/${task.id}`, { stage: "done" }, token)).status).toBe(404);
      expect((await send("GET", `/v1/tasks/${task.id}/updates`, undefined, token)).status).toBe(404);
      expect((await send("POST", `/v1/tasks/${task.id}/updates`, { body: "x" }, token)).status).toBe(404);
    }
    expect((await send("PATCH", `/v1/tasks/${own.id}`, { stage: "doing" }, token)).status).toBe(200);
    expect((await send("POST", `/v1/tasks/${own.id}/updates`, { body: "Started" }, token)).status).toBe(200);
    const denied: Array<[string, string, unknown?]> = [
      ["PATCH", `/v1/tasks/${own.id}`, { owner: "Bharat" }],
      ["PATCH", `/v1/tasks/${own.id}`, { stage: "done", title: "x" }],
      ["DELETE", `/v1/tasks/${own.id}`],
      ["POST", "/v1/tasks", { title: "x" }],
      ["GET", "/v1/tasks/export"],
      ["POST", "/v1/tasks/import", {}],
      ["POST", "/v1/tasks/presets", { presets: ["gstr1"] }],
      ["POST", "/v1/companies", { name: "x" }],
      ["POST", "/v1/people", { name: "x" }],
      ["DELETE", "/v1/people/Asha"],
    ];
    for (const [method, path, body] of denied) {
      expect((await send(method, path, body, token)).status, `${method} ${path}`).toBe(403);
    }
  });

  it("records test results", async () => {
    const { send, join, addTask } = await setup();
    const { token } = await join("Asha", "mine");
    const test = await addTask({ title: "Check login", owner: "Asha", kind: "test", link: "https://example.com" });
    const work = await addTask({ title: "Work", owner: "Asha" });
    const report = (id: string, body: unknown) =>
      send<{ task: BoardTask }>("POST", `/v1/tasks/${id}/test-result`, body, token);
    expect((await report(test.id, { passed: false })).status).toBe(400);
    expect((await report(work.id, { passed: true })).status).toBe(409);
    expect((await report(test.id, { passed: false, note: "Button is dead" })).json.task).toMatchObject({
      stage: "blocked",
      last_update: "Test failed: Button is dead",
    });
    expect((await report(test.id, { passed: true })).json.task).toMatchObject({
      stage: "done",
      last_update: "Test passed",
    });
    expect((await send("POST", "/v1/tasks", { title: "x", link: "javascript:alert(1)" })).status).toBe(400);
  });

  it("only lets owners and admins manage access, and revokes it at once", async () => {
    const { env, send, join, builder } = await setup();
    const { token, member } = await join("Asha", "company");
    for (const [method, path, body] of [
      ["GET", "/v1/team", undefined],
      ["POST", "/v1/team", { person: "Asha", view: "full" }],
      ["POST", "/v1/team/link", { person: "Asha" }],
    ] as const) {
      expect((await send(method, path, body, builder.token)).status).toBe(403);
      expect((await send(method, path, body, token)).status).toBe(403);
    }
    expect((await send("DELETE", "/v1/people/Asha", undefined, token)).status).toBe(403);

    const stream = await call(app, env, `/v1/inbox/stream?handle=${member.handle}`, { token });
    expect(stream.status).toBe(200);
    const { reader } = await readSse(stream, (text) => text.includes(":ok"));
    const ended = reader.read().then(
      (chunk) => chunk.done,
      () => true,
    );
    const revoked = await send<AccessResult>("POST", "/v1/team", { person: "Asha", view: "none" });
    expect(revoked.json.member?.status).toBe("none");
    expect(await ended).toBe(true);
    expect((await send("GET", "/v1/tasks", undefined, token)).status).toBe(401);
  });

  it("streams only task changes to limited views", async () => {
    const { env, send, join, addTask } = await setup();
    const { token, member } = await join("Asha", "mine");
    await send("POST", "/v1/messages", { from_handle: "@owner", to_handle: "@asha", body: "internal note" });
    const stream = await call(app, env, `/v1/inbox/stream?handle=${member.handle}`, { token });
    await send("POST", "/v1/cards", { title: "Private card" });
    await send("POST", "/v1/presence", { handle: "@owner", machine_id: "secret-host", status: "online" });
    const task = await addTask({ title: "Anything" });
    const { text, reader } = await readSse(stream, (value) => value.includes("event: company_tasks"));
    expect(text).not.toMatch(/Private card|internal note|secret-host/);
    expect(text).not.toContain(task.id);
    await closeSse(reader);
  });

  it("does not honour a session once the person becomes an admin", async () => {
    const { send, join } = await setup();
    const { token, member } = await join("Asha", "full");
    await send("PATCH", `/v1/identities/${member.handle}`, { role: "admin" });
    expect((await send("GET", "/v1/me", undefined, token)).status).toBe(401);
    expect((await send("POST", "/v1/team/link", { person: "Asha" })).json.error?.code).toBe("privileged_member");
  });
});
