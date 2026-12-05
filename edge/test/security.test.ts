import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { call, createTestContext, seedIdentity } from "./harness";
import type { Env } from "../src/types";

async function createCard(
  env: Env,
  token: string,
  body: Record<string, unknown>,
): Promise<{ id: string; version: number; lease_expires_at: string | null }> {
  const response = await call(app, env, "/v1/cards", { method: "POST", token, body });
  expect(response.status).toBe(200);
  return ((await response.json()) as { card: { id: string; version: number; lease_expires_at: string | null } })
    .card;
}

async function mcpTool(
  env: Env,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ status: number; body: { error?: { code: number; data?: { status?: number } }; result?: unknown } }> {
  const response = await call(app, env, "/mcp", {
    method: "POST",
    token,
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });
  return { status: response.status, body: (await response.json()) as { error?: { code: number } } };
}

describe("authorization hardening", () => {
  it("limits decisions to owner/admin while keeping the self-approval 403", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");
    const other = await seedIdentity(db, "@other", "builder");
    const observer = await seedIdentity(db, "@observer", "observer");

    const card = await createCard(env, owner.token, {
      title: "Review me",
      status: "review",
      lease_agent: "@builder",
    });

    const self = await call(app, env, `/v1/cards/${card.id}/decision`, {
      method: "POST",
      token: builder.token,
      body: { action: "approve" },
    });
    expect(self.status).toBe(403);
    expect(((await self.json()) as { error: { code: string } }).error.code).toBe("self_approval_forbidden");

    for (const token of [other.token, observer.token]) {
      const denied = await call(app, env, `/v1/cards/${card.id}/decision`, {
        method: "POST",
        token,
        body: { action: "approve" },
      });
      expect(denied.status).toBe(403);
    }

    const approved = await call(app, env, `/v1/cards/${card.id}/decision`, {
      method: "POST",
      token: owner.token,
      body: { action: "approve" },
    });
    expect(approved.status).toBe(200);
  });

  it("keeps observer identities read-only across HTTP and MCP writes", async () => {
    const { env, db } = createTestContext();
    const observer = await seedIdentity(db, "@observer", "observer");
    const owner = await seedIdentity(db, "@owner", "owner");
    await seedIdentity(db, "@agent", "builder");

    const message = await call(app, env, "/v1/messages", {
      method: "POST",
      token: observer.token,
      body: { from_handle: "@observer", to_handle: "@agent", body: "nope" },
    });
    expect(message.status).toBe(403);

    const card = await call(app, env, "/v1/cards", {
      method: "POST",
      token: observer.token,
      body: { title: "nope" },
    });
    expect(card.status).toBe(403);

    const standard = await call(app, env, "/v1/standards", {
      method: "POST",
      token: observer.token,
      body: { title: "nope", body: "nope" },
    });
    expect(standard.status).toBe(403);

    const schedule = await call(app, env, "/v1/schedules", {
      method: "POST",
      token: observer.token,
      body: { cron: "* * * * *", to_handle: "@agent", body: "nope" },
    });
    expect(schedule.status).toBe(403);

    const lease = await mcpTool(env, observer.token, "claim_lease", { card_id: "card_x", version: 1 });
    expect(lease.status).toBe(403);

    const posted = await mcpTool(env, observer.token, "post_message", {
      to_handle: "@agent",
      body: "nope",
    });
    expect(posted.status).toBe(403);

    const read = await call(app, env, "/v1/cards", { token: observer.token });
    expect(read.status).toBe(200);

    const ownerCard = await createCard(env, owner.token, { title: "allowed" });
    expect(ownerCard.id).toMatch(/^card_/);
  });

  it("does not let another identity claim a lease that has no expiry", async () => {
    const { env, db } = createTestContext();
    await seedIdentity(db, "@owner", "owner");
    const carol = await seedIdentity(db, "@carol", "builder");
    const mallory = await seedIdentity(db, "@mallory", "builder");

    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO cards
           (id, title, description, status, assignee, lease_agent, lease_expires_at, revision_token, version, created_by, created_at, updated_at)
         VALUES (?, ?, NULL, 'running', NULL, ?, NULL, ?, 1, '@owner', ?, ?)`,
      )
      .run("card_null_expiry", "Carols work", "@carol", "rev_1", now, now);

    const stolen = await mcpTool(env, mallory.token, "claim_lease", {
      card_id: "card_null_expiry",
      version: 1,
    });
    expect(stolen.status).toBe(409);

    const holder = await mcpTool(env, carol.token, "claim_lease", {
      card_id: "card_null_expiry",
      version: 1,
    });
    expect(holder.status).toBe(200);
  });

  it("gives a card-creation lease an expiry and refuses a third-party claim", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const carol = await seedIdentity(db, "@carol", "builder");
    const mallory = await seedIdentity(db, "@mallory", "builder");

    const card = await createCard(env, owner.token, {
      title: "Assigned",
      status: "running",
      lease_agent: "@carol",
    });
    expect(card.lease_expires_at).not.toBeNull();

    const stolen = await mcpTool(env, mallory.token, "claim_lease", { card_id: card.id, version: 1 });
    expect(stolen.status).toBe(409);

    const held = await mcpTool(env, carol.token, "claim_lease", { card_id: card.id, version: 1 });
    expect(held.status).toBe(200);
  });

  it("blocks builder done-submissions and non-holders", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");
    const other = await seedIdentity(db, "@other", "builder");

    const card = await createCard(env, owner.token, {
      title: "Submit me",
      status: "running",
      lease_agent: "@builder",
    });

    const done = await mcpTool(env, builder.token, "submit_result", {
      card_id: card.id,
      summary: "I approve myself",
      status: "done",
    });
    expect(done.status).toBe(403);

    const notMine = await mcpTool(env, other.token, "submit_result", {
      card_id: card.id,
      summary: "Not my lease",
    });
    expect(notMine.status).toBe(403);

    const review = await mcpTool(env, builder.token, "submit_result", {
      card_id: card.id,
      summary: "Ready for review",
    });
    expect(review.status).toBe(200);
  });

  it("prevents an admin from promoting itself or rotating the owner token", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const admin = await seedIdentity(db, "@admin-2", "admin");
    const selfPromote = await call(app, env, "/v1/identities/@admin-2", {
      method: "PATCH",
      token: admin.token,
      body: { role: "owner" },
    });
    expect(selfPromote.status).toBe(403);

    const rotateOwner = await call(app, env, "/v1/identities/@owner", {
      method: "PATCH",
      token: admin.token,
      body: { token: "an-attacker-controlled-token" },
    });
    expect(rotateOwner.status).toBe(403);

    const mintOwner = await call(app, env, "/v1/identities", {
      method: "POST",
      token: admin.token,
      body: { handle: "@new-owner", role: "owner" },
    });
    expect(mintOwner.status).toBe(403);

    const ownerPromotes = await call(app, env, "/v1/identities/@admin-2", {
      method: "PATCH",
      token: owner.token,
      body: { role: "owner" },
    });
    expect(ownerPromotes.status).toBe(200);
  });

  it("does not reopen a done message with a late claimed ack", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const agent = await seedIdentity(db, "@agent", "builder");

    const created = await call(app, env, "/v1/messages", {
      method: "POST",
      token: owner.token,
      body: { from_handle: "@owner", to_handle: "@agent", body: "finish me" },
    });
    const message = (await created.json()) as { id: string };

    const done = await call(app, env, `/v1/messages/${message.id}/ack`, {
      method: "POST",
      token: agent.token,
      body: { status: "done" },
    });
    expect(done.status).toBe(200);

    const reopen = await call(app, env, `/v1/messages/${message.id}/ack`, {
      method: "POST",
      token: agent.token,
      body: { status: "claimed" },
    });
    expect(reopen.status).toBe(409);
    expect(db.one<{ status: string }>("SELECT status FROM messages WHERE id = ?", message.id)?.status).toBe("done");
  });

  it("blocks observers from acknowledging messages addressed to them", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const observer = await seedIdentity(db, "@observer", "observer");

    const created = await call(app, env, "/v1/messages", {
      method: "POST",
      token: owner.token,
      body: { from_handle: "@owner", to_handle: "@observer", body: "fyi" },
    });
    expect(created.status).toBe(200);
    const message = (await created.json()) as { id: string };

    const ack = await call(app, env, `/v1/messages/${message.id}/ack`, {
      method: "POST",
      token: observer.token,
      body: { status: "done" },
    });
    expect(ack.status).toBe(403);
    expect(db.one<{ status: string }>("SELECT status FROM messages WHERE id = ?", message.id)?.status).toBe("unread");
  });

  it("refuses builder deletion of a schedule with null created_by", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");
    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO schedules
           (id, name, cron, from_handle, to_handle, command, body, enabled, next_run_at, last_run_at, created_by, created_at, updated_at)
         VALUES ('sch_orphan', 'orphan', '* * * * *', '@owner', '@builder', NULL, 'hi', 1, '2026-12-01T00:00:00.000Z', NULL, NULL, ?, ?)`,
      )
      .run(now, now);

    const denied = await call(app, env, "/v1/schedules/sch_orphan", {
      method: "DELETE",
      token: builder.token,
    });
    expect(denied.status).toBe(403);

    const allowed = await call(app, env, "/v1/schedules/sch_orphan", {
      method: "DELETE",
      token: owner.token,
    });
    expect(allowed.status).toBe(200);
  });

  it("prevents builders from creating a card directly in done status", async () => {
    const { env, db } = createTestContext();
    const builder = await seedIdentity(db, "@builder", "builder");

    const denied = await call(app, env, "/v1/cards", {
      method: "POST",
      token: builder.token,
      body: { title: "Skip review", status: "done" },
    });
    expect(denied.status).toBe(403);
  });

  it("refuses claiming a lease on a card that is already done", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");

    const card = await createCard(env, owner.token, { title: "Finished", status: "done" });
    const claimed = await mcpTool(env, builder.token, "claim_lease", {
      card_id: card.id,
      version: card.version,
    });
    expect(claimed.status).toBe(409);
  });

  it("rejects invalid submit_result status and oversized summaries", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");

    const card = await createCard(env, owner.token, {
      title: "Bounded submit",
      status: "running",
      lease_agent: "@builder",
    });

    const badStatus = await mcpTool(env, builder.token, "submit_result", {
      card_id: card.id,
      summary: "ok",
      status: "invalid_status",
    });
    expect(badStatus.body.error?.code).toBe(-32602);

    const hugeSummary = await mcpTool(env, builder.token, "submit_result", {
      card_id: card.id,
      summary: "x".repeat(65_537),
    });
    expect(hugeSummary.body.error?.code).toBe(-32602);
  });

  it("rejects non-string or whitespace-padded tokens on identity writes", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    await seedIdentity(db, "@target", "builder");

    const nonString = await call(app, env, "/v1/identities", {
      method: "POST",
      token: owner.token,
      body: { handle: "@numtok", role: "builder", token: 12345678901234567 },
    });
    expect(nonString.status).toBe(400);

    const padded = await call(app, env, "/v1/identities", {
      method: "POST",
      token: owner.token,
      body: { handle: "@padtok", role: "builder", token: "  padded-token-123456  " },
    });
    expect(padded.status).toBe(400);

    const patchPadded = await call(app, env, "/v1/identities/@target", {
      method: "PATCH",
      token: owner.token,
      body: { token: "  padded-token-123456  " },
    });
    expect(patchPadded.status).toBe(400);
  });

  it("enforces request body size caps on REST and MCP even with a lying Content-Length", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");

    const restPayload = JSON.stringify({
      from_handle: "@owner",
      to_handle: "@owner",
      body: "a".repeat(256 * 1024 + 100),
    });
    const restBytes = new TextEncoder().encode(restPayload);
    const restStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(restBytes);
        controller.close();
      },
    });
    const restRes = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${owner.token}`,
          "content-type": "application/json",
          "content-length": "10",
        },
        body: restStream,
        // @ts-expect-error Node fetch supports duplex for streaming request bodies.
        duplex: "half",
      },
      env,
    );
    expect(restRes.status).toBe(413);

    const mcpPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      params: { pad: "b".repeat(1024 * 1024 + 100) },
    });
    const mcpRes = await app.request(
      "/mcp",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${owner.token}`,
          "content-type": "application/json",
        },
        body: mcpPayload,
      },
      env,
    );
    expect(mcpRes.status).toBe(413);
  });

  it("parameterises SQL and escapes LIKE wildcards in standards search", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");

    await createCard(env, owner.token, { title: "Legit card", status: "ready" });
    await call(app, env, "/v1/standards", {
      method: "POST",
      token: owner.token,
      body: { title: "Use 100% parameterised SQL", body: "Never interpolate." },
    });
    await call(app, env, "/v1/standards", {
      method: "POST",
      token: owner.token,
      body: { title: "Unrelated doc", body: "Plain text." },
    });

    const injection = encodeURIComponent("' OR '1'='1'; DROP TABLE cards; --");
    const stdRes = await call(app, env, `/v1/standards?q=${injection}`, { token: owner.token });
    expect(stdRes.status).toBe(200);
    expect(((await stdRes.json()) as { standards: unknown[] }).standards).toEqual([]);

    const cardsRes = await call(app, env, "/v1/cards", { token: owner.token });
    expect(cardsRes.status).toBe(200);
    expect(((await cardsRes.json()) as { cards: unknown[] }).cards).toHaveLength(1);

    const pctRes = await call(app, env, `/v1/standards?q=${encodeURIComponent("100%")}`, { token: owner.token });
    expect(pctRes.status).toBe(200);
    const pctStandards = ((await pctRes.json()) as { standards: Array<{ title: string }> }).standards;
    expect(pctStandards.map((s) => s.title)).toEqual(["Use 100% parameterised SQL"]);

    const mcpPct = await mcpTool(env, owner.token, "read_standards", { query: "%" });
    expect(mcpPct.status).toBe(200);
    const mcpList = (mcpPct.body.result as { structuredContent: { standards: Array<{ title: string }> } })
      .structuredContent.standards;
    expect(mcpList.map((s) => s.title)).toEqual(["Use 100% parameterised SQL"]);
  });

  it("never leaks tokens, token hashes, or secrets in any response", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const rawNewToken = "placeholder-token-created-not-secret";

    const ownerHash = db.one<{ token_hash: string }>(
      "SELECT token_hash FROM identities WHERE handle = ?",
      "@owner",
    )!.token_hash;

    const createdId = await call(app, env, "/v1/identities", {
      method: "POST",
      token: owner.token,
      body: { handle: "@fresh", role: "builder", token: rawNewToken },
    });
    expect(createdId.status).toBe(200);
    const freshHash = db.one<{ token_hash: string }>(
      "SELECT token_hash FROM identities WHERE handle = ?",
      "@fresh",
    )!.token_hash;

    const patchedId = await call(app, env, "/v1/identities/@fresh", {
      method: "PATCH",
      token: owner.token,
      body: { display_name: "Fresh Bot", token: "placeholder-token-rotated-not-secret" },
    });
    expect(patchedId.status).toBe(200);
    const rotatedHash = db.one<{ token_hash: string }>(
      "SELECT token_hash FROM identities WHERE handle = ?",
      "@fresh",
    )!.token_hash;

    const secrets = [
      owner.token,
      ownerHash,
      rawNewToken,
      freshHash,
      "placeholder-token-rotated-not-secret",
      rotatedHash,
      env.OPS_INGEST_SECRET!,
    ];

    const responses = [
      await createdId.text(),
      await patchedId.text(),
      await (await call(app, env, "/health")).text(),
      await (await call(app, env, "/v1/cards", { token: owner.token })).text(),
      await (await call(app, env, "/v1/presence", { token: owner.token })).text(),
      await (await call(app, env, "/v1/standards", { token: owner.token })).text(),
      await (await call(app, env, "/v1/schedules", { token: owner.token })).text(),
      await (await call(app, env, "/v1/cards")).text(),
      await (await call(app, env, "/v1/nonexistent", { token: owner.token })).text(),
      JSON.stringify((await mcpTool(env, owner.token, "whats_running")).body),
    ];

    for (const body of responses) {
      for (const secret of secrets) {
        expect(body).not.toContain(secret);
      }
    }
  });

  it("restricts POST /v1/standards to owner and admin identities", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const admin = await seedIdentity(db, "@admin", "admin");
    const builder = await seedIdentity(db, "@builder", "builder");

    const denied = await call(app, env, "/v1/standards", {
      method: "POST",
      token: builder.token,
      body: { title: "Agent rule", body: "Self-written rule" },
    });
    expect(denied.status).toBe(403);

    for (const token of [owner.token, admin.token]) {
      const allowed = await call(app, env, "/v1/standards", {
        method: "POST",
        token,
        body: { title: `Human rule ${token.slice(0, 6)}`, body: "Explicitly approved" },
      });
      expect(allowed.status).toBe(200);
    }
  });
});
