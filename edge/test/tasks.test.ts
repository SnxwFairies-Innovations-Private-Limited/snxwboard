import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { call, closeSse, createTestContext, readSse, seedIdentity } from "./harness";

interface Task {
  id: string;
  title: string;
  stage: string;
  due_date: string | null;
  due_day: number | null;
  proof: string;
  steps: Array<{ text: string; done: boolean }>;
  last_update: string | null;
  company_id: string | null;
  owner: string | null;
}
interface Board {
  tasks: Task[];
  companies: Array<{ id: string; name: string }>;
  people: string[];
}

async function setup() {
  const context = createTestContext();
  const owner = await seedIdentity(context.db, "@owner", "owner");
  const builder = await seedIdentity(context.db, "@builder", "builder");
  const observer = await seedIdentity(context.db, "@viewer", "observer");
  const send = async <T>(method: string, path: string, body?: unknown, token = owner.token) => {
    const res = await call(app, context.env, path, { method, token, body });
    return { status: res.status, json: (await res.json()) as T & { error?: { code: string } } };
  };
  const board = async () => (await send<Board>("GET", "/v1/tasks")).json;
  const create = async (body: Record<string, unknown>) =>
    (await send<{ task: Task }>("POST", "/v1/tasks", body)).json.task;
  return { ...context, owner, builder, observer, send, board, create };
}

describe("company tasks", () => {
  it("creates the next occurrence once when a repeating task is done, and removes it on reopen", async () => {
    const { send, board, create } = await setup();
    const task = await create({
      title: "GSTR-3B",
      due_date: "2027-01-31",
      repeat_rule: "monthly",
      proof: "ARN1",
      steps: [{ text: "File", done: true }],
    });
    const done = await send<{ task: Task; next_task: Task }>("PATCH", `/v1/tasks/${task.id}`, { stage: "done" });
    expect(done.json.task.stage).toBe("done");
    expect(done.json.next_task).toMatchObject({
      due_date: "2027-02-28",
      due_day: 31,
      stage: "todo",
      proof: "",
      steps: [{ text: "File", done: false }],
    });

    await send("PATCH", `/v1/tasks/${task.id}`, { stage: "done" });
    expect((await board()).tasks).toHaveLength(2);

    const reopened = await send<{ removed_task_id: string }>("PATCH", `/v1/tasks/${task.id}`, { stage: "todo" });
    expect(reopened.json.removed_task_id).toBe(done.json.next_task.id);
    expect((await board()).tasks.map((t) => t.id)).toEqual([task.id]);

    const again = await send<{ next_task: Task }>("PATCH", `/v1/tasks/${task.id}`, { stage: "done" });
    expect(again.json.next_task.id).toBe(done.json.next_task.id);
    const third = await send<{ next_task: Task }>("PATCH", `/v1/tasks/${again.json.next_task.id}`, { stage: "done" });
    expect(third.json.next_task.due_date).toBe("2027-03-31");
  });

  it("keeps a next occurrence someone has already worked on", async () => {
    const { send, board, create } = await setup();
    const task = await create({ title: "PF", due_date: "2027-01-15", repeat_rule: "monthly" });
    const { json } = await send<{ next_task: Task }>("PATCH", `/v1/tasks/${task.id}`, { stage: "done" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await send("POST", `/v1/tasks/${json.next_task.id}/updates`, { body: "Started early" });
    const reopened = await send<{ removed_task_id: null }>("PATCH", `/v1/tasks/${task.id}`, { stage: "doing" });
    expect(reopened.json.removed_task_id).toBeNull();
    expect((await board()).tasks).toHaveLength(2);
  });

  it("removes the next occurrence on reopen even after the due date or repeat was edited", async () => {
    const { send, board, create } = await setup();
    for (const edit of [{ due_date: "2027-02-10" }, { repeat_rule: "none" }]) {
      const task = await create({ title: "ESIC", due_date: "2027-01-15", repeat_rule: "monthly" });
      const { json } = await send<{ next_task: Task }>("PATCH", `/v1/tasks/${task.id}`, { stage: "done" });
      await send("PATCH", `/v1/tasks/${task.id}`, edit);
      const reopened = await send<{ removed_task_id: string }>("PATCH", `/v1/tasks/${task.id}`, { stage: "todo" });
      expect(reopened.json.removed_task_id).toBe(json.next_task.id);
      expect((await board()).tasks.map((t) => t.id)).toEqual([task.id]);
      await send("DELETE", `/v1/tasks/${task.id}`);
    }
  });

  it("saves a stage and its message together or not at all", async () => {
    const { send, board, create } = await setup();
    const task = await create({ title: "Bank visit" });
    const path = `/v1/tasks/${task.id}`;
    expect((await send("PATCH", path, { stage: "blocked", update: " " })).status).toBe(400);
    expect((await board()).tasks[0].stage).toBe("todo");
    const stuck = await send<{ task: Task }>("PATCH", path, { stage: "blocked", update: "Stuck: OTP" });
    expect(stuck.json.task).toMatchObject({ stage: "blocked", last_update: "Stuck: OTP" });
    const { json } = await send<{ updates: { body: string }[] }>("GET", `${path}/updates`);
    expect(json.updates.map((item) => item.body)).toEqual(["Stuck: OTP", "Stage: To do → Blocked"]);
  });

  it("logs stage, owner and posted updates with the caller's handle", async () => {
    const { send, create, builder } = await setup();
    const task = await create({ title: "Open account" });
    await send("PATCH", `/v1/tasks/${task.id}`, { stage: "blocked", owner: "Asha" }, builder.token);
    const posted = await send<{ task: Task }>("POST", `/v1/tasks/${task.id}/updates`, { body: " Waiting " });
    expect(posted.json.task.last_update).toBe("Waiting");
    const { json } = await send<{ updates: Array<{ actor: string; body: string }> }>(
      "GET",
      `/v1/tasks/${task.id}/updates`,
    );
    expect(json.updates.map((u) => u.body).sort()).toEqual([
      "Assigned to: Asha",
      "Stage: To do → Blocked",
      "Waiting",
    ]);
    expect(json.updates.find((u) => u.body.startsWith("Stage"))?.actor).toBe("@builder");
  });

  it("deletes and restores a task", async () => {
    const { send, board, create } = await setup();
    const task = await create({ title: "Mistake" });
    expect((await send("DELETE", `/v1/tasks/${task.id}`)).status).toBe(200);
    expect((await board()).tasks).toEqual([]);
    expect((await send("DELETE", `/v1/tasks/${task.id}`)).status).toBe(404);
    expect((await send("PATCH", `/v1/tasks/${task.id}`, { title: "x" })).status).toBe(404);
    expect((await send("POST", `/v1/tasks/${task.id}/restore`)).status).toBe(200);
    expect((await board()).tasks).toHaveLength(1);
  });

  it("adds compliance presets once per company", async () => {
    const { send, board } = await setup();
    const { json } = await send<{ company: { id: string } }>("POST", "/v1/companies", { name: "Acme" });
    const body = { company_id: json.company.id, owner: "Asha", presets: ["tds_payment", "gstr1"] };
    expect((await send("POST", "/v1/tasks/presets", body)).json).toEqual({ added: 2, skipped: 0 });
    expect((await send("POST", "/v1/tasks/presets", body)).json).toEqual({ added: 0, skipped: 2 });
    expect((await send("POST", "/v1/tasks/presets", { presets: ["gstr1"] })).json).toEqual({ added: 1, skipped: 0 });
    expect((await send("POST", "/v1/tasks/presets", { presets: ["nope"] })).status).toBe(400);
    expect((await board()).tasks).toHaveLength(3);
  });

  it("manages companies and people", async () => {
    const { send, board } = await setup();
    const { json } = await send<{ company: { id: string } }>("POST", "/v1/companies", { name: "Acme" });
    expect((await send("POST", "/v1/companies", { name: "acme" })).status).toBe(409);
    const task = await send<{ task: Task }>("POST", "/v1/tasks", { title: "A", company_id: json.company.id });
    expect((await send("DELETE", `/v1/companies/${json.company.id}`)).json.error?.code).toBe("company_in_use");
    await send("DELETE", `/v1/tasks/${task.json.task.id}`);
    expect((await send("DELETE", `/v1/companies/${json.company.id}`)).status).toBe(200);
    await send("POST", "/v1/people", { name: "CA / CS" });
    await send("POST", "/v1/people", { name: "CA / CS" });
    expect((await board()).people).toEqual(["CA / CS"]);
    expect((await send("DELETE", `/v1/people/${encodeURIComponent("CA / CS")}`)).status).toBe(200);
    expect((await board()).people).toEqual([]);
  });

  it("rejects bad input, observers and anonymous callers", async () => {
    const { send, create, observer, env } = await setup();
    const task = await create({ title: "A" });
    for (const body of [
      {},
      { title: " " },
      { title: "x".repeat(201) },
      { title: "A", due_date: "2027-02-30" },
      { title: "A", stage: "nope" },
      { title: "A", company_id: "co_missing" },
      { title: "A", steps: [{ done: true }] },
    ]) {
      expect((await send("POST", "/v1/tasks", body)).status, JSON.stringify(body)).toBe(400);
    }
    const writes: Array<[string, string, unknown?]> = [
      ["POST", "/v1/tasks", { title: "A" }],
      ["PATCH", `/v1/tasks/${task.id}`, { title: "B" }],
      ["DELETE", `/v1/tasks/${task.id}`],
      ["POST", `/v1/tasks/${task.id}/updates`, { body: "x" }],
      ["POST", "/v1/tasks/presets", { presets: ["gstr1"] }],
      ["POST", "/v1/tasks/import", {}],
      ["POST", "/v1/companies", { name: "x" }],
      ["POST", "/v1/people", { name: "x" }],
    ];
    for (const [method, path, body] of writes) {
      expect((await send(method, path, body, observer.token)).status, `${method} ${path}`).toBe(403);
    }
    expect((await send("GET", "/v1/tasks", undefined, observer.token)).status).toBe(200);
    expect((await call(app, env, "/v1/tasks")).status).toBe(401);
  });

  it("restores a backup, brings back deleted tasks and keeps newer edits", async () => {
    const { send, board, create, builder } = await setup();
    const company = (await send<{ company: { id: string } }>("POST", "/v1/companies", { name: "Acme" })).json.company;
    await send("POST", "/v1/people", { name: "Asha" });
    const kept = await create({ title: "Kept", company_id: company.id, due_date: "2027-01-31", repeat_rule: "monthly" });
    const removed = await create({ title: "Removed" });
    await send("POST", `/v1/tasks/${kept.id}/updates`, { body: "First" });
    const backup = (await send<Record<string, unknown>>("GET", "/v1/tasks/export")).json;

    await new Promise((resolve) => setTimeout(resolve, 5));
    await send("DELETE", `/v1/tasks/${removed.id}`);
    await send("PATCH", `/v1/tasks/${kept.id}`, { title: "Edited later" });
    expect((await send("POST", "/v1/tasks/import", backup)).status).toBe(200);
    expect((await board()).tasks.map((t) => t.title).sort()).toEqual(["Edited later", "Removed"]);

    const fresh = await setup();
    expect((await fresh.send("POST", "/v1/tasks/import", backup)).status).toBe(200);
    const restored = await fresh.board();
    expect(restored.people).toEqual(["Asha"]);
    expect(restored.tasks.find((t) => t.title === "Kept")).toMatchObject({
      company_id: company.id,
      due_day: 31,
      last_update: "First",
    });
    expect((await send("POST", "/v1/tasks/import", backup, builder.token)).status).toBe(403);
    expect((await send("POST", "/v1/tasks/import", { tasks: [{ id: "bad id", title: "x" }] })).status).toBe(400);
  });

  it("tells connected boards about changes", async () => {
    const { env, owner, create } = await setup();
    const stream = await call(app, env, "/v1/inbox/stream?handle=@owner", { token: owner.token });
    await create({ title: "Live" });
    const { text, reader } = await readSse(stream, (t) => t.includes("event: company_tasks"));
    expect(text).toContain("event: company_tasks");
    await closeSse(reader);
  });

  it("serves the task tools over MCP", async () => {
    const { env, owner, observer } = await setup();
    const tool = async (name: string, args: Record<string, unknown>, token = owner.token) => {
      const res = await call(app, env, "/mcp", {
        method: "POST",
        token,
        body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      });
      return (await res.json()) as {
        result?: { structuredContent: { task: Task; next_task?: Task; tasks: Task[] } };
        error?: { code: number };
      };
    };
    const created = await tool("create_company_task", {
      title: "TDS payment",
      due_date: "2020-03-07",
      repeat_rule: "tds",
      owner: "Asha",
    });
    const id = created.result!.structuredContent.task.id;
    const listed = await tool("list_company_tasks", { due_within_days: 0, owner: "Asha", query: "tds" });
    expect(listed.result!.structuredContent.tasks.map((t) => t.id)).toEqual([id]);
    const updated = await tool("update_company_task", { task_id: id, update: "Paid", stage: "done" });
    expect(updated.result!.structuredContent.next_task?.due_date).toBe("2020-04-30");
    expect(updated.result!.structuredContent.task.last_update).toBe("Paid");
    expect((await tool("list_company_tasks", { stage: "nope" })).error?.code).toBe(-32602);
    expect((await tool("create_company_task", { title: "x" }, observer.token)).error?.code).toBe(-32023);
  });
});
