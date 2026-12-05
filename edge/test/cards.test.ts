import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { call, createTestContext, seedIdentity } from "./harness";

async function createCard(
  appArg: typeof app,
  env: Parameters<typeof call>[1],
  token: string,
  body: Record<string, unknown>,
) {
  const response = await call(appArg, env, "/v1/cards", { method: "POST", token, body });
  expect(response.status).toBe(200);
  return (await response.json()) as { card: { id: string; version: number; status: string } };
}

describe("cards", () => {
  it("blocks builder self-approval but allows an owner to decide", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");

    const { card } = await createCard(app, env, owner.token, {
      title: "Ship the thing",
      status: "review",
      lease_agent: "@builder",
    });
    expect(card.version).toBe(1);

    const denied = await call(app, env, `/v1/cards/${card.id}/decision`, {
      method: "POST",
      token: builder.token,
      body: { action: "approve" },
    });
    expect(denied.status).toBe(403);
    const deniedBody = (await denied.json()) as { error: { code: string } };
    expect(deniedBody.error.code).toBe("self_approval_forbidden");

    const approved = await call(app, env, `/v1/cards/${card.id}/decision`, {
      method: "POST",
      token: owner.token,
      body: { action: "approve" },
    });
    expect(approved.status).toBe(200);
    const approvedBody = (await approved.json()) as {
      card: { status: string; lease_agent: string | null; version: number };
    };
    expect(approvedBody.card.status).toBe("done");
    expect(approvedBody.card.lease_agent).toBeNull();
    expect(approvedBody.card.version).toBe(2);

    const audits = db.query<{ action: string; actor: string }>(
      "SELECT action, actor FROM audit_events WHERE subject = ?",
      card.id,
    );
    expect(audits.some((row) => row.action === "card.decision" && row.actor === "@owner")).toBe(true);
  });

  it("enqueues the feedback as an unread message on revise", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    await seedIdentity(db, "@builder", "builder");

    const { card } = await createCard(app, env, owner.token, {
      title: "Needs another pass",
      status: "review",
      lease_agent: "@builder",
    });

    const response = await call(app, env, `/v1/cards/${card.id}/decision`, {
      method: "POST",
      token: owner.token,
      body: { action: "revise", feedback: "Please add the missing test" },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      card: { status: string; lease_agent: string | null };
      message: { id: string; status: string };
    };
    expect(body.card.status).toBe("todo");
    expect(body.card.lease_agent).toBeNull();
    expect(body.message.status).toBe("unread");

    const message = db.one<{ to_handle: string; body: string; status: string; card_id: string }>(
      "SELECT to_handle, body, status, card_id FROM messages WHERE id = ?",
      body.message.id,
    );
    expect(message).toEqual({
      to_handle: "@builder",
      body: "Please add the missing test",
      status: "unread",
      card_id: card.id,
    });

    const audits = db.query<{ action: string }>(
      "SELECT action FROM audit_events WHERE subject = ?",
      card.id,
    );
    expect(audits.some((row) => row.action === "card.decision")).toBe(true);
  });

  it("requires feedback for revise and a title for standard promotion", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    await seedIdentity(db, "@builder", "builder");
    const { card } = await createCard(app, env, owner.token, {
      title: "Guard rails",
      status: "review",
      lease_agent: "@builder",
    });

    const noFeedback = await call(app, env, `/v1/cards/${card.id}/decision`, {
      method: "POST",
      token: owner.token,
      body: { action: "revise" },
    });
    expect(noFeedback.status).toBe(400);

    const noTitle = await call(app, env, `/v1/cards/${card.id}/decision`, {
      method: "POST",
      token: owner.token,
      body: { action: "approve", promote_to_standard: true },
    });
    expect(noTitle.status).toBe(400);
  });

  it("promotes an approved card into standards in the same transaction", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    await seedIdentity(db, "@builder", "builder");
    const { card } = await createCard(app, env, owner.token, {
      title: "Run the tests",
      description: "The how",
      status: "review",
      lease_agent: "@builder",
    });

    const response = await call(app, env, `/v1/cards/${card.id}/decision`, {
      method: "POST",
      token: owner.token,
      body: {
        action: "approve",
        promote_to_standard: true,
        standard_title: "Always run the tests",
        feedback: "Because regressions are expensive.",
      },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      standard: { title: string; body: string; tags: string; created_by: string };
    };
    expect(body.standard.title).toBe("Always run the tests");
    expect(body.standard.body).toBe("Because regressions are expensive.");
    expect(JSON.parse(body.standard.tags)).toEqual([`card:${card.id}`]);
    expect(body.standard.created_by).toBe("@owner");

    const standards = await call(app, env, "/v1/standards", { token: owner.token });
    const standardsBody = (await standards.json()) as { standards: Array<{ title: string }> };
    expect(standardsBody.standards.map((row) => row.title)).toContain("Always run the tests");
  });

  it("prevents a builder from leasing a card to another handle", async () => {
    const { env, db } = createTestContext();
    const builder = await seedIdentity(db, "@builder", "builder");
    const response = await call(app, env, "/v1/cards", {
      method: "POST",
      token: builder.token,
      body: { title: "Mine", lease_agent: "@someone-else" },
    });
    expect(response.status).toBe(403);
  });

  it("rejects an invalid card status filter", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const response = await call(app, env, "/v1/cards?status=nonsense", { token: owner.token });
    expect(response.status).toBe(400);
  });

  it("lets owner snooze and unsnooze review cards, blocks builder snooze, and clears snooze on decision", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");

    const { card } = await createCard(app, env, owner.token, {
      title: "Snooze target",
      status: "review",
      lease_agent: "@builder",
    });

    const denied = await call(app, env, `/v1/cards/${card.id}/snooze`, {
      method: "POST",
      token: builder.token,
      body: { duration_minutes: 120 },
    });
    expect(denied.status).toBe(403);

    const snoozed = await call(app, env, `/v1/cards/${card.id}/snooze`, {
      method: "POST",
      token: owner.token,
      body: { duration_minutes: 120 },
    });
    expect(snoozed.status).toBe(200);
    const snoozedBody = (await snoozed.json()) as { card: { snoozed_until: string | null } };
    expect(snoozedBody.card.snoozed_until).not.toBeNull();

    const audits = db.query<{ action: string }>(
      "SELECT action FROM audit_events WHERE subject = ? AND action = 'card.snooze'",
      card.id,
    );
    expect(audits).toHaveLength(1);

    const unsnoozed = await call(app, env, `/v1/cards/${card.id}/snooze`, {
      method: "POST",
      token: owner.token,
      body: { duration_minutes: null },
    });
    expect(unsnoozed.status).toBe(200);
    expect(((await unsnoozed.json()) as { card: { snoozed_until: string | null } }).card.snoozed_until).toBeNull();

    await call(app, env, `/v1/cards/${card.id}/snooze`, {
      method: "POST",
      token: owner.token,
      body: { duration_minutes: 60 },
    });

    const approved = await call(app, env, `/v1/cards/${card.id}/decision`, {
      method: "POST",
      token: owner.token,
      body: { action: "approve" },
    });
    expect(approved.status).toBe(200);
    expect(((await approved.json()) as { card: { snoozed_until: string | null } }).card.snoozed_until).toBeNull();
  });

  it("manages card_dependencies, rejects cycles/self-blocks, and filters GET /v1/cards?ready=true", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");

    const { card: prereq } = await createCard(app, env, owner.token, {
      title: "Prerequisite PR",
      status: "ready",
    });
    const { card: downstream } = await createCard(app, env, owner.token, {
      title: "Downstream task",
      status: "ready",
      blocked_by: [prereq.id],
    });

    const selfDep = await call(app, env, `/v1/cards/${prereq.id}/dependencies`, {
      method: "POST",
      token: owner.token,
      body: { blocker_id: prereq.id },
    });
    expect(selfDep.status).toBe(400);

    const cycle = await call(app, env, `/v1/cards/${prereq.id}/dependencies`, {
      method: "POST",
      token: owner.token,
      body: { blocker_id: downstream.id },
    });
    expect(cycle.status).toBe(409);

    const readyBefore = await call(app, env, "/v1/cards?ready=true", { token: owner.token });
    const readyBeforeBody = (await readyBefore.json()) as {
      cards: Array<{ id: string; blocked_by: string[] }>;
    };
    expect(readyBeforeBody.cards.map((c) => c.id)).toEqual([prereq.id]);

    const allBefore = await call(app, env, "/v1/cards", { token: owner.token });
    const allBeforeBody = (await allBefore.json()) as {
      cards: Array<{ id: string; blocked_by: string[] }>;
    };
    expect(allBeforeBody.cards.find((c) => c.id === downstream.id)?.blocked_by).toEqual([prereq.id]);

    const doneRes = await call(app, env, `/v1/cards/${prereq.id}/decision`, {
      method: "POST",
      token: owner.token,
      body: { action: "approve" },
    });
    expect(doneRes.status).toBe(200);

    const readyAfter = await call(app, env, "/v1/cards?ready=true", { token: owner.token });
    const readyAfterBody = (await readyAfter.json()) as {
      cards: Array<{ id: string; blocked_by: string[] }>;
    };
    expect(readyAfterBody.cards.map((c) => c.id)).toEqual([downstream.id]);
    expect(readyAfterBody.cards[0]?.blocked_by).toEqual([]);

    const addAgain = await call(app, env, `/v1/cards/${downstream.id}/dependencies`, {
      method: "POST",
      token: owner.token,
      body: { blocker_id: prereq.id },
    });
    expect(addAgain.status).toBe(200);

    const removed = await call(app, env, `/v1/cards/${downstream.id}/dependencies/${prereq.id}`, {
      method: "DELETE",
      token: owner.token,
    });
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as { deleted: boolean }).deleted).toBe(true);
  });
});
