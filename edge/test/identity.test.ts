import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { call, createTestContext, seedIdentity } from "./harness";

describe("identity administration", () => {
  it("creates an identity with a hashed token and audits the change", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");

    const created = await call(app, env, "/v1/identities", {
      method: "POST",
      token: owner.token,
      body: {
        handle: "@new-agent",
        role: "builder",
        token: "a-sufficiently-long-token",
        machine_id: "machine-7",
      },
    });
    expect(created.status).toBe(200);
    const text = await created.text();
    expect(text).not.toContain("a-sufficiently-long-token");
    const body = JSON.parse(text) as { identity: { handle: string; role: string } };
    expect(body.identity).toMatchObject({ handle: "@new-agent", role: "builder" });

    const stored = db.one<{ token_hash: string }>(
      "SELECT token_hash FROM identities WHERE handle = ?",
      "@new-agent",
    );
    expect(stored?.token_hash).not.toBe("a-sufficiently-long-token");
    expect(stored?.token_hash).toMatch(/^[0-9a-f]{64}$/);

    const authenticated = await call(app, env, "/v1/cards", { token: "a-sufficiently-long-token" });
    expect(authenticated.status).toBe(200);

    expect(
      db.one("SELECT id FROM audit_events WHERE action = 'identity.create' AND subject = '@new-agent'"),
    ).toBeTruthy();
  });

  it("audits a role change without recording the token", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const agent = await seedIdentity(db, "@agent", "builder");

    const patched = await call(app, env, "/v1/identities/@agent", {
      method: "PATCH",
      token: owner.token,
      body: { role: "observer", token: "another-long-enough-token" },
    });
    expect(patched.status).toBe(200);
    const body = (await patched.json()) as { identity: { role: string } };
    expect(body.identity.role).toBe("observer");

    const audit = db.one<{ detail: string }>(
      "SELECT detail FROM audit_events WHERE action = 'identity.update' AND subject = '@agent'",
    );
    expect(audit).toBeTruthy();
    expect(audit!.detail).not.toContain("another-long-enough-token");
    expect(JSON.parse(audit!.detail).changed).toEqual(["role", "token"]);

    const oldToken = await call(app, env, "/v1/cards", { token: agent.token });
    expect(oldToken.status).toBe(401);
    const newToken = await call(app, env, "/v1/cards", { token: "another-long-enough-token" });
    expect(newToken.status).toBe(200);
  });

  it("forbids builders from creating identities", async () => {
    const { env, db } = createTestContext();
    const builder = await seedIdentity(db, "@builder", "builder");
    const response = await call(app, env, "/v1/identities", {
      method: "POST",
      token: builder.token,
      body: { handle: "@x", role: "builder" },
    });
    expect(response.status).toBe(403);
  });

  it("returns 409 for a duplicate handle", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    await seedIdentity(db, "@dupe", "builder");
    const response = await call(app, env, "/v1/identities", {
      method: "POST",
      token: owner.token,
      body: { handle: "@dupe", role: "builder" },
    });
    expect(response.status).toBe(409);
  });
});
