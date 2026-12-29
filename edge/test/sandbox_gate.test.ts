import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { call, createTestContext, seedIdentity } from "./harness";
import type { Env } from "../src/types";

async function createCard(env: Env, token: string, title: string): Promise<string> {
  const res = await call(app, env, "/v1/cards", {
    method: "POST",
    token,
    body: { title, status: "ready" },
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { card: { id: string } }).card.id;
}

describe("sandbox opt-in gating", () => {
  it("rejects dispatch when SANDBOX_ENABLED=false", async () => {
    const { env: base, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const env = {
      ...base,
      SANDBOX_ENABLED: "false",
      SANDBOX_DISPATCH_URL: "https://sandbox.example.com",
      SANDBOX_DISPATCH_SECRET: "test-sandbox-secret",
      SANDBOX_CALLBACK_URL: "https://api.example.com/v1/sandbox/callback",
    } as Env;
    const cardId = await createCard(env, owner.token, "Disabled sandbox card");
    const res = await call(app, env, `/v1/cards/${cardId}/dispatch`, {
      method: "POST",
      token: owner.token,
      body: {},
    });
    expect(res.status).toBe(501);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("sandbox_disabled");
    expect(body.error.message).toContain("opt-in");
  });

  it("requires SANDBOX_ENABLED=true even when workspace sandbox_enabled=1", async () => {
    const { env: base, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const env = {
      ...base,
      SANDBOX_DISPATCH_URL: "https://sandbox.example.com",
      SANDBOX_DISPATCH_SECRET: "test-sandbox-secret",
      SANDBOX_CALLBACK_URL: "https://api.example.com/v1/sandbox/callback",
    } as Env;
    db.db.prepare("UPDATE workspaces SET sandbox_enabled = 1 WHERE id = 'workspace'").run();
    const cardId = await createCard(env, owner.token, "Strict opt-in card");
    const res = await call(app, env, `/v1/cards/${cardId}/dispatch`, {
      method: "POST",
      token: owner.token,
      body: {},
    });
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("sandbox_disabled");
  });

  it("rejects non-default workspace dispatch when sandbox_enabled=0", async () => {
    const { env: base, db } = createTestContext();
    db.db
      .prepare("INSERT INTO workspaces (id, slug, name, sandbox_enabled, created_at, updated_at) VALUES ('ws_other','other','Other',0,?,?)")
      .run(new Date().toISOString(), new Date().toISOString());
    await seedIdentity(db, "@other", "owner", undefined, "other@example.com");
    db.db.prepare("UPDATE identities SET workspace_id = 'ws_other' WHERE handle = '@other'").run();
    const ownerRow = db.one<{ id: string; token_hash: string }>(
      "SELECT id, token_hash FROM identities WHERE handle = '@other'",
    )!;
    const env = {
      ...base,
      SANDBOX_ENABLED: "true",
      SANDBOX_DISPATCH_URL: "https://sandbox.example.com",
      SANDBOX_DISPATCH_SECRET: "test-sandbox-secret",
      SANDBOX_CALLBACK_URL: "https://api.example.com/v1/sandbox/callback",
    } as Env;
    void ownerRow;
    const token = "tok_other_workspace_secret_value";
    const { sha256Hex } = await import("../src/auth");
    db.db
      .prepare("UPDATE identities SET token_hash = ? WHERE handle = '@other'")
      .run(await sha256Hex(token));
    const cardId = await createCard(env, token, "Other workspace card");
    const res = await call(app, env, `/v1/cards/${cardId}/dispatch`, {
      method: "POST",
      token,
      body: {},
    });
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("sandbox_not_enabled");
  });

  it("allows opt-in sandbox dispatch for a workspace with sandbox_enabled=1", async () => {
    const { env: base, db } = createTestContext();
    db.db
      .prepare("INSERT INTO workspaces (id, slug, name, sandbox_enabled, created_at, updated_at) VALUES ('ws_on','on','On',1,?,?)")
      .run(new Date().toISOString(), new Date().toISOString());
    await seedIdentity(db, "@on", "owner", undefined, "on@example.com");
    const token = "tok_on_workspace_secret_value";
    const { sha256Hex } = await import("../src/auth");
    db.db.prepare("UPDATE identities SET workspace_id = 'ws_on', token_hash = ? WHERE handle = '@on'").run(await sha256Hex(token));
    const env = {
      ...base,
      SANDBOX_ENABLED: "true",
      HOSTED_MULTI_TENANT: "true",
    } as Env;
    const cardId = await createCard(env, token, "Enabled workspace card");
    const res = await call(app, env, `/v1/cards/${cardId}/dispatch`, {
      method: "POST",
      token,
      body: {},
    });
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("sandbox_not_configured");
  });
});
