import { describe, expect, it } from "vitest";
import worker, { app } from "../src/index";
import { call, createTestContext, seedIdentity } from "./harness";
import { runDueSchedules } from "../src/schedules";

describe("schedules", () => {
  it("fires a due cron once, then again only on the next occurrence", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    await seedIdentity(db, "@agent", "builder");

    const created = await call(app, env, "/v1/schedules", {
      method: "POST",
      token: owner.token,
      body: {
        name: "minute tick",
        cron: "* * * * *",
        to_handle: "@agent",
        body: "tick",
      },
    });
    expect(created.status).toBe(200);
    const schedule = ((await created.json()) as { schedule: { id: string; next_run_at: string } }).schedule;
    expect(schedule.next_run_at).toBeTruthy();

    db.db
      .prepare("UPDATE schedules SET next_run_at = ? WHERE id = ?")
      .run("2026-11-25T10:00:00.000Z", schedule.id);

    const first = await runDueSchedules(env, new Date("2026-11-25T10:00:30.000Z"));
    expect(first.fired).toBe(1);
    expect(db.query("SELECT seq FROM messages WHERE to_handle = ? AND body = 'tick'", "@agent")).toHaveLength(1);

    const second = await runDueSchedules(env, new Date("2026-11-25T10:00:30.000Z"));
    expect(second.fired).toBe(0);
    expect(db.query("SELECT seq FROM messages WHERE to_handle = ? AND body = 'tick'", "@agent")).toHaveLength(1);

    const third = await runDueSchedules(env, new Date("2026-11-25T10:01:05.000Z"));
    expect(third.fired).toBe(1);
    expect(db.query("SELECT seq FROM messages WHERE to_handle = ? AND body = 'tick'", "@agent")).toHaveLength(2);

    const row = db.one<{ next_run_at: string; last_run_at: string }>(
      "SELECT next_run_at, last_run_at FROM schedules WHERE id = ?",
      schedule.id,
    );
    expect(row?.last_run_at).toBe("2026-11-25T10:01:05.000Z");
    expect(row?.next_run_at).toBe("2026-11-25T10:02:00.000Z");
  });

  it("rejects an invalid cron expression", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const response = await call(app, env, "/v1/schedules", {
      method: "POST",
      token: owner.token,
      body: { cron: "not a cron", to_handle: "@agent", body: "x" },
    });
    expect(response.status).toBe(400);
  });

  it("lists schedules and lets only the creator or an admin delete one", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");
    await seedIdentity(db, "@agent", "builder");
    const created = await call(app, env, "/v1/schedules", {
      method: "POST",
      token: owner.token,
      body: { cron: "0 9 * * 1-5", to_handle: "@agent", body: "standup" },
    });
    const schedule = ((await created.json()) as { schedule: { id: string } }).schedule;

    const listed = await call(app, env, "/v1/schedules", { token: owner.token });
    expect(listed.status).toBe(200);
    const schedules = ((await listed.json()) as { schedules: Array<{ id: string }> }).schedules;
    expect(schedules.map((row) => row.id)).toEqual([schedule.id]);

    const forbidden = await call(app, env, `/v1/schedules/${schedule.id}`, {
      method: "DELETE",
      token: builder.token,
    });
    expect(forbidden.status).toBe(403);

    const deleted = await call(app, env, `/v1/schedules/${schedule.id}`, {
      method: "DELETE",
      token: owner.token,
    });
    expect(deleted.status).toBe(200);
    expect(
      db.one("SELECT id FROM audit_events WHERE action = 'schedule.delete' AND subject = ?", schedule.id),
    ).toBeTruthy();

    const again = await call(app, env, `/v1/schedules/${schedule.id}`, {
      method: "DELETE",
      token: owner.token,
    });
    expect(again.status).toBe(404);
    expect(
      db.query("SELECT id FROM audit_events WHERE action = 'schedule.delete' AND subject = ?", schedule.id),
    ).toHaveLength(1);
  });

  it("disables and audits a stored schedule whose cron no longer parses", async () => {
    const { env, db } = createTestContext();
    await seedIdentity(db, "@agent", "builder");
    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO schedules
           (id, name, cron, from_handle, to_handle, command, body, enabled, next_run_at, last_run_at, created_by, created_at, updated_at)
         VALUES ('sch_bad', NULL, 'not a cron', '@owner', '@agent', NULL, 'x', 1, '2000-01-01T00:00:00.000Z', NULL, '@owner', ?, ?)`,
      )
      .run(now, now);

    const result = await runDueSchedules(env, new Date("2026-11-25T10:00:30.000Z"));
    expect(result.fired).toBe(0);
    expect(db.one<{ enabled: number }>("SELECT enabled FROM schedules WHERE id = 'sch_bad'")?.enabled).toBe(0);
    expect(
      db.one("SELECT id FROM audit_events WHERE action = 'schedule.disabled' AND subject = 'sch_bad'"),
    ).toBeTruthy();
  });

  it("caps each workspace fairly per tick and only writes board messages", async () => {
    const { env, db } = createTestContext();
    await seedIdentity(db, "@owner", "owner");
    await seedIdentity(db, "@agent", "builder");

    const now = new Date().toISOString();
    const insert = db.db.prepare(
      `INSERT INTO schedules
         (id, workspace_id, name, cron, from_handle, to_handle, command, body, enabled, next_run_at, last_run_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, '0 * * * *', '@owner', '@agent', NULL, ?, 1, '2026-11-25T10:00:00.000Z', NULL, '@owner', ?, ?)`,
    );
    for (let i = 1; i <= 25; i += 1) {
      insert.run(`sch_bulk_${i}`, "workspace", `bulk-${i}`, `msg-${i}`, now, now);
    }
    db.db
      .prepare(
        "INSERT INTO workspaces (id, slug, name, sandbox_enabled, created_at, updated_at) VALUES ('ws_other','other','Other',0,?,?)",
      )
      .run(now, now);
    for (let i = 1; i <= 12; i += 1) {
      insert.run(`sch_other_${i}`, "ws_other", `other-${i}`, `other-msg-${i}`, now, now);
    }

    const tick = new Date("2026-11-25T10:00:30.000Z");
    const first = await runDueSchedules(env, tick);
    expect(first.fired).toBe(10);
    expect(db.query("SELECT seq FROM messages WHERE workspace_id = 'workspace'")).toHaveLength(5);
    expect(db.query("SELECT seq FROM messages WHERE workspace_id = 'ws_other'")).toHaveLength(5);

    for (let run = 0; run < 4; run += 1) {
      await worker.scheduled(
        { cron: "* * * * *", scheduledTime: tick.getTime(), noRetry() {} } as unknown as ScheduledController,
        env,
        { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext,
      );
    }
    expect(db.query("SELECT seq FROM messages")).toHaveLength(37);

    expect(db.query("SELECT id FROM cards")).toHaveLength(0);
    expect(db.query("SELECT id FROM standards")).toHaveLength(0);
    expect(db.query("SELECT seq FROM ops_events")).toHaveLength(0);
    expect(db.query("SELECT id FROM identities")).toHaveLength(2);
  });

  it("enforces per-identity schedule cap, unknown recipient, and sender spoofing checks", async () => {
    const { env, db } = createTestContext();
    const builder = await seedIdentity(db, "@builder", "builder");
    await seedIdentity(db, "@agent", "builder");

    const unknownTarget = await call(app, env, "/v1/schedules", {
      method: "POST",
      token: builder.token,
      body: { cron: "* * * * *", to_handle: "@ghost", body: "hi" },
    });
    expect(unknownTarget.status).toBe(400);

    const spoofedFrom = await call(app, env, "/v1/schedules", {
      method: "POST",
      token: builder.token,
      body: { cron: "* * * * *", from_handle: "@agent", to_handle: "@agent", body: "hi" },
    });
    expect(spoofedFrom.status).toBe(403);

    const now = new Date().toISOString();
    const insert = db.db.prepare(
      `INSERT INTO schedules
         (id, name, cron, from_handle, to_handle, command, body, enabled, next_run_at, last_run_at, created_by, created_at, updated_at)
       VALUES (?, NULL, '0 * * * *', '@builder', '@agent', NULL, 'x', 1, '2026-12-01T00:00:00.000Z', NULL, '@builder', ?, ?)`,
    );
    for (let i = 1; i <= 50; i += 1) {
      insert.run(`sch_cap_${i}`, now, now);
    }
    const capped = await call(app, env, "/v1/schedules", {
      method: "POST",
      token: builder.token,
      body: { cron: "0 * * * *", to_handle: "@agent", body: "51st" },
    });
    expect(capped.status).toBe(429);
  });
});
