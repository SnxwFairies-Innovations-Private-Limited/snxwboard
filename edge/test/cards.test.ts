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
});
