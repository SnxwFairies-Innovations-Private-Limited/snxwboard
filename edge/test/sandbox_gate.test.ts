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

  it("rejects dispatch when the workspace sandbox_enabled flag is 0 and hosted mode is on", async () => {
    const { env: base, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const env = {
      ...base,
      HOSTED_MULTI_TENANT: "true",
      SANDBOX_DISPATCH_URL: "https://sandbox.example.com",
      SANDBOX_DISPATCH_SECRET: "test-sandbox-secret",
      SANDBOX_CALLBACK_URL: "https://api.example.com/v1/sandbox/callback",
    } as Env;
    db.db.prepare("UPDATE workspaces SET sandbox_enabled = 0 WHERE id = 'workspace'").run();
    const cardId = await createCard(env, owner.token, "Hosted workspace card");
    const res = await call(app, env, `/v1/cards/${cardId}/dispatch`, {
      method: "POST",
      token: owner.token,
      body: {},
    });
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("sandbox_not_enabled");
  });

  it("allows opt-in sandbox dispatch only when workspace sandbox_enabled=1", async () => {
    const { env: base, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const env = {
      ...base,
      HOSTED_MULTI_TENANT: "true",
    } as Env;
    db.db.prepare("UPDATE workspaces SET sandbox_enabled = 1 WHERE id = 'workspace'").run();
    const cardId = await createCard(env, owner.token, "Opted-in workspace card");
    const res = await call(app, env, `/v1/cards/${cardId}/dispatch`, {
      method: "POST",
      token: owner.token,
      body: {},
    });
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("sandbox_not_configured");
  });
});
