import { afterEach, describe, expect, it } from "vitest";
import worker, {
  app,
  classifyWorkspaceWriteRoute,
  QUOTA_EXEMPT_MUTATIONS,
} from "../src/index";
import {
  SESSION_COOKIE_NAME,
  identityForDeviceId,
  sha256Hex,
  signCookieValue,
  verifyCookieValue,
} from "../src/auth";
import { deviceAuthServerKey } from "../src/device_auth";
import { runDueSchedules } from "../src/schedules";
import type { Env } from "../src/types";
import {
  call,
  createTestContext,
  installFakeWebSocketPair,
  seedIdentity,
  type FakeWebSocket,
  type TestContext,
} from "./harness";

const origin = "https://board.example.com";
const sessionSecret = "test-session-secret-security-hardening";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function deviceEnv(env: Env): Env {
  return { ...env, SESSION_SECRET: sessionSecret, WEB_APP_URL: origin };
}

function csrfHeaders(cookie: string, extra: Record<string, string> = {}): Record<string, string> {
  return { cookie, origin, "x-snxw-csrf": "1", ...extra };
}

async function cookieOwner(
  ctx: TestContext,
  env: Env,
  handle = "@owner",
): Promise<{ token: string; cookie: string; id: string }> {
  const seeded = await seedIdentity(ctx.db, handle, "owner", undefined, `${handle.slice(1)}@example.com`);
  const row = ctx.db.one<{ id: string }>("SELECT id FROM identities WHERE handle = ?", handle)!;
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const value = await signCookieValue(
    JSON.stringify({ typ: "session", sub: row.id, sv: 1, exp }),
    env.SESSION_SECRET!,
    "session",
  );
  return {
    token: seeded.token,
    id: row.id,
    cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
  };
}

async function startDevice(
  env: Env,
  body: Record<string, unknown> = {},
): Promise<{ device_code: string; user_code: string }> {
  const res = await call(app, env, "/v1/auth/device/start", {
    method: "POST",
    headers: typeof body.cfIp === "string" ? { "cf-connecting-ip": body.cfIp } : undefined,
    body: {
      device_name: "Workstation",
      machine_id: "machine-1",
      os: "linux",
      arch: "amd64",
      ...body,
    },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { device_code: string; user_code: string };
}

async function createDevice(
  env: Env,
  ownerCookie: string,
  deviceName = "Workstation",
  machineId = "machine-1",
): Promise<{
  device: { id: string; handle: string; device_name: string };
  grant: { cloud_token: string; ops_secret: string; device_id: string; handle: string };
  start: { device_code: string; user_code: string };
}> {
  const start = await startDevice(env, { device_name: deviceName, machine_id: machineId });
  const approve = await call(app, env, "/v1/auth/device/approve", {
    method: "POST",
    headers: csrfHeaders(ownerCookie),
    body: { code: start.user_code },
  });
  expect(approve.status).toBe(200);
  const approved = (await approve.json()) as {
    device: { id: string; handle: string; device_name: string };
  };
  const poll = await call(app, env, "/v1/auth/device/poll", {
    method: "POST",
    body: { device_code: start.device_code },
  });
  expect(poll.status).toBe(200);
  const grant = (await poll.json()) as {
    cloud_token: string;
    ops_secret: string;
    device_id: string;
    handle: string;
  };
  return { device: approved.device, grant, start };
}

function googleIdToken(email: string, aud: string): string {
  const b64 = (value: string) => btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `${b64(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64(
    JSON.stringify({
      iss: "https://accounts.google.com",
      aud,
      email,
      email_verified: true,
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
  )}.signature`;
}

function cookiePair(setCookie: string | null, name: string): string | null {
  if (!setCookie) return null;
  for (const part of setCookie.split(/,(?=[^;,]+=)/)) {
    const pair = part.split(";")[0]?.trim() ?? "";
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return null;
}

async function oauthSignIn(env: Env, email: string): Promise<string> {
  const start = await call(app, env, "/v1/auth/google/start?next=/");
  expect(start.status).toBe(302);
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
  const stateCookie = cookiePair(start.headers.get("set-cookie"), "snxw_oauth_state")!;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://oauth2.googleapis.com/token") {
      return Response.json({
        access_token: "google-token",
        id_token: googleIdToken(email, env.GOOGLE_CLIENT_ID ?? "google-client-id"),
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  const callback = await call(
    app,
    env,
    `/v1/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`,
    { headers: { cookie: stateCookie } },
  );
  expect(callback.status).toBe(302);
  const session = cookiePair(callback.headers.get("set-cookie"), SESSION_COOKIE_NAME);
  expect(session).toBeTruthy();
  return session!;
}

describe("security hardening regressions", () => {
  it("prevents cross-purpose cookies and device WS tickets from escalating or being reused", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const env = deviceEnv(ctx.env);
      const owner = await cookieOwner(ctx, env);
      const { device, grant } = await createDevice(env, owner.cookie);

      const ticketRes = await call(app, env, "/v1/inbox/ws-ticket", {
        method: "POST",
        token: grant.cloud_token,
      });
      expect(ticketRes.status).toBe(200);
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      expect(await verifyCookieValue(ticket, sessionSecret, "ws-ticket")).not.toBeNull();
      expect(await verifyCookieValue(ticket, sessionSecret, "session")).toBeNull();
      expect(await verifyCookieValue(ticket, sessionSecret, "oauth-state")).toBeNull();

      const cookieEscalation = await call(app, env, "/v1/inbox/ws", {
        headers: {
          upgrade: "websocket",
          cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(ticket)}`,
          origin,
          "x-snxw-csrf": "1",
        },
      });
      expect(cookieEscalation.status).toBe(401);

      const ownerHandleEscalation = await call(
        app,
        env,
        `/v1/inbox/ws?handle=${encodeURIComponent("@owner")}&ticket=${encodeURIComponent(ticket)}`,
        { headers: { upgrade: "websocket" } },
      );
      expect(ownerHandleEscalation.status).toBe(403);

      const deviceSocketRes = await call(
        app,
        env,
        `/v1/inbox/ws?handle=${encodeURIComponent(device.handle)}&ticket=${encodeURIComponent(ticket)}`,
        { headers: { upgrade: "websocket" } },
      );
      expect(deviceSocketRes.status).toBe(101);
      const socket = ctx.state.sockets[ctx.state.sockets.length - 1] as FakeWebSocket;
      expect(socket.attachment).toMatchObject({ deviceId: device.id, handle: device.handle });
      const rebuilt = await identityForDeviceId(ctx.db as never, device.id);
      expect(rebuilt).toMatchObject({
        role: "builder",
        handle: device.handle,
        device_id: device.id,
        auth_method: "device",
      });

      const replay = await call(
        app,
        env,
        `/v1/inbox/ws?handle=${encodeURIComponent(device.handle)}&ticket=${encodeURIComponent(ticket)}`,
        { headers: { upgrade: "websocket" } },
      );
      expect(replay.status).toBe(401);
      expect(((await replay.json()) as { error: { code: string } }).error.code).toBe("ticket_reused");

      const unconfigured = { ...env, SESSION_SECRET: undefined } as Env;
      expect(deviceAuthServerKey({ ...ctx.env, SESSION_SECRET: undefined, OPS_INGEST_SECRET: "opaque" } as Env)).toBeNull();
      const startWithoutSession = await call(app, unconfigured, "/v1/auth/device/start", {
        method: "POST",
        body: { machine_id: "machine-x" },
      });
      expect(startWithoutSession.status).toBe(503);
      expect(((await startWithoutSession.json()) as { error: { code: string } }).error.code).toBe(
        "device_auth_not_configured",
      );
      const pollWithoutSession = await call(app, unconfigured, "/v1/auth/device/poll", {
        method: "POST",
        body: { device_code: "x" },
      });
      expect(pollWithoutSession.status).toBe(503);
      const ticketWithoutSession = await call(app, unconfigured, "/v1/inbox/ws-ticket", {
        method: "POST",
        token: owner.token,
      });
      expect(ticketWithoutSession.status).toBe(503);
      expect(((await ticketWithoutSession.json()) as { error: { code: string } }).error.code).toBe(
        "ws_not_configured",
      );
    } finally {
      restorePair();
    }
  });

  it("rejects device tokens once the owner is demoted or loses full board view", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await cookieOwner(ctx, env);
    const { grant } = await createDevice(env, owner.cookie);

    expect((await call(app, env, "/v1/cards", { token: grant.cloud_token })).status).toBe(200);
    ctx.db.db.prepare("UPDATE identities SET role = 'observer' WHERE handle = '@owner'").run();
    expect((await call(app, env, "/v1/cards", { token: grant.cloud_token })).status).toBe(401);
    ctx.db.db.prepare("UPDATE identities SET role = 'owner', board_view = 'mine' WHERE handle = '@owner'").run();
    expect((await call(app, env, "/v1/cards", { token: grant.cloud_token })).status).toBe(401);
    expect(await identityForDeviceId(ctx.db as never, grant.device_id)).toBeNull();
  });

  it("prevents unverified admin-created identities from capturing OAuth accounts or owner email", async () => {
    const ctx = createTestContext();
    const env = {
      ...deviceEnv(ctx.env),
      HOSTED_MULTI_TENANT: "true",
      OWNER_EMAILS: "owner@example.com",
      GOOGLE_CLIENT_ID: "google-client-id",
      GOOGLE_CLIENT_SECRET: "google-client-secret",
    } as Env;
    const attackerCookie = await oauthSignIn(env, "attacker@example.com");
    const attackerRow = ctx.db.one<{ workspace_id: string }>(
      "SELECT workspace_id FROM identities WHERE email = 'attacker@example.com'",
    )!;
    expect(attackerRow.workspace_id).toMatch(/^ws_/);

    const spoofVictim = await call(app, env, "/v1/identities", {
      method: "POST",
      headers: csrfHeaders(attackerCookie),
      body: {
        handle: "@spoof-victim",
        email: "victim@corp.com",
        role: "builder",
        email_verified_at: new Date().toISOString(),
      },
    });
    expect(spoofVictim.status).toBe(200);
    const spoofOwner = await call(app, env, "/v1/identities", {
      method: "POST",
      headers: csrfHeaders(attackerCookie),
      body: { handle: "@spoof-owner", email: "owner@example.com", role: "builder" },
    });
    expect(spoofOwner.status).toBe(403);
    expect(((await spoofOwner.json()) as { error: { message: string } }).error.message).toContain(
      "reserved",
    );
    const spoofRow = ctx.db.one<{ email_verified_at: string | null; workspace_id: string }>(
      "SELECT email_verified_at, workspace_id FROM identities WHERE handle = '@spoof-victim'",
    )!;
    expect(spoofRow.email_verified_at).toBeNull();
    expect(spoofRow.workspace_id).toBe(attackerRow.workspace_id);
    expect(
      ctx.db.one("SELECT id FROM identities WHERE handle = '@spoof-owner'"),
    ).toBeUndefined();

    const victimCookie = await oauthSignIn(env, "victim@corp.com");
    const victim = ctx.db.one<{
      id: string;
      role: string;
      workspace_id: string;
      email_verified_at: string | null;
      handle: string;
    }>(
      "SELECT id, role, workspace_id, email_verified_at, handle FROM identities WHERE email = 'victim@corp.com' AND email_verified_at IS NOT NULL",
    )!;
    expect(victim.role).toBe("owner");
    expect(victim.workspace_id).toMatch(/^ws_/);
    expect(victim.workspace_id).not.toBe(attackerRow.workspace_id);
    expect(victim.email_verified_at).not.toBeNull();
    expect(
      ctx.db.one<{ owner_identity_id: string; sandbox_enabled: number }>(
        "SELECT owner_identity_id, sandbox_enabled FROM workspaces WHERE id = ?",
        victim.workspace_id,
      ),
    ).toMatchObject({ owner_identity_id: victim.id, sandbox_enabled: 0 });
    const victimMe = await call(app, env, "/v1/auth/me", { headers: { cookie: victimCookie } });
    expect(await victimMe.json()).toMatchObject({
      handle: victim.handle,
      workspace_id: victim.workspace_id,
      role: "owner",
    });

    const ownerCookie = await oauthSignIn(env, "owner@example.com");
    const ownerIdentity = ctx.db.one<{ role: string; workspace_id: string; handle: string; email_verified_at: string | null }>(
      "SELECT role, workspace_id, handle, email_verified_at FROM identities WHERE email = 'owner@example.com' AND email_verified_at IS NOT NULL",
    )!;
    expect(ownerIdentity.role).toBe("owner");
    expect(ownerIdentity.workspace_id).toBe("workspace");
    expect(ownerIdentity.email_verified_at).not.toBeNull();
    const ownerMe = await call(app, env, "/v1/auth/me", { headers: { cookie: ownerCookie } });
    expect(await ownerMe.json()).toMatchObject({
      handle: ownerIdentity.handle,
      workspace_id: "workspace",
      role: "owner",
    });
  });

  it("blocks verified self-email changes, clears verified_at on other PATCH email changes, and keeps owner email reserved", async () => {
    const ctx = createTestContext();
    const env = {
      ...deviceEnv(ctx.env),
      HOSTED_MULTI_TENANT: "true",
      OWNER_EMAILS: "owner@example.com",
      GOOGLE_CLIENT_ID: "google-client-id",
      GOOGLE_CLIENT_SECRET: "google-client-secret",
    } as Env;
    const aliceCookie = await oauthSignIn(env, "alice@example.com");
    const aliceRow = ctx.db.one<{ id: string; workspace_id: string; handle: string }>(
      "SELECT id, workspace_id, handle FROM identities WHERE email = 'alice@example.com'",
    )!;
    expect(aliceRow.workspace_id).not.toBe("workspace");

    const selfPatch = await call(app, env, `/v1/identities/${encodeURIComponent(aliceRow.handle)}`, {
      method: "PATCH",
      headers: csrfHeaders(aliceCookie),
      body: { email: "victim@corp.com" },
    });
    expect(selfPatch.status).toBe(403);
    expect(((await selfPatch.json()) as { error: { code: string } }).error.code).toBe(
      "email_change_unsupported",
    );
    const aliceAfter = ctx.db.one<{ email: string; email_verified_at: string | null }>(
      "SELECT email, email_verified_at FROM identities WHERE id = ?",
      aliceRow.id,
    )!;
    expect(aliceAfter.email).toBe("alice@example.com");
    expect(aliceAfter.email_verified_at).not.toBeNull();

    const unchangedEmail = await call(app, env, `/v1/identities/${encodeURIComponent(aliceRow.handle)}`, {
      method: "PATCH",
      headers: csrfHeaders(aliceCookie),
      body: { email: "alice@example.com", display_name: "Alice" },
    });
    expect(unchangedEmail.status).toBe(200);
    const aliceUnchanged = ctx.db.one<{ email_verified_at: string | null; display_name: string }>(
      "SELECT email_verified_at, display_name FROM identities WHERE id = ?",
      aliceRow.id,
    )!;
    expect(aliceUnchanged.email_verified_at).toBe(aliceAfter.email_verified_at);
    expect(aliceUnchanged.display_name).toBe("Alice");

    const teammate = await call(app, env, "/v1/identities", {
      method: "POST",
      headers: csrfHeaders(aliceCookie),
      body: { handle: "@teammate", email: "old@corp.com", role: "builder" },
    });
    expect(teammate.status).toBe(200);
    const teammateRow = ctx.db.one<{ id: string; email_verified_at: string | null }>(
      "SELECT id, email_verified_at FROM identities WHERE handle = '@teammate'",
    )!;
    expect(teammateRow.email_verified_at).toBeNull();
    const verifiedAt = new Date().toISOString();
    ctx.db.db
      .prepare("UPDATE identities SET email_verified_at = ? WHERE id = ?")
      .run(verifiedAt, teammateRow.id);

    const patchEmail = await call(app, env, "/v1/identities/@teammate", {
      method: "PATCH",
      headers: csrfHeaders(aliceCookie),
      body: { email: "victim@corp.com" },
    });
    expect(patchEmail.status).toBe(200);
    const patched = ctx.db.one<{ email: string; email_verified_at: string | null; workspace_id: string }>(
      "SELECT email, email_verified_at, workspace_id FROM identities WHERE id = ?",
      teammateRow.id,
    )!;
    expect(patched.email).toBe("victim@corp.com");
    expect(patched.email_verified_at).toBeNull();
    expect(patched.workspace_id).toBe(aliceRow.workspace_id);

    const victimCookie = await oauthSignIn(env, "victim@corp.com");
    const victimRow = ctx.db.one<{ workspace_id: string; email_verified_at: string | null }>(
      "SELECT workspace_id, email_verified_at FROM identities WHERE email = 'victim@corp.com' AND email_verified_at IS NOT NULL",
    )!;
    expect(victimRow.workspace_id).toMatch(/^ws_/);
    expect(victimRow.workspace_id).not.toBe(aliceRow.workspace_id);
    expect((await call(app, env, "/v1/auth/me", { headers: { cookie: victimCookie } })).status).toBe(200);

    const patchReserved = await call(app, env, "/v1/identities/@teammate", {
      method: "PATCH",
      headers: csrfHeaders(aliceCookie),
      body: { email: "owner@example.com" },
    });
    expect(patchReserved.status).toBe(403);
    expect(((await patchReserved.json()) as { error: { message: string } }).error.message).toContain(
      "reserved",
    );

    const ownerCookie = await oauthSignIn(env, "owner@example.com");
    const ownerMe = await call(app, env, "/v1/auth/me", { headers: { cookie: ownerCookie } });
    expect(await ownerMe.json()).toMatchObject({ workspace_id: "workspace", role: "owner" });
  });

  it("clears pre-seeded owner token, sessions, and invites on first verified owner login", async () => {
    const ctx = createTestContext();
    const env = {
      ...deviceEnv(ctx.env),
      HOSTED_MULTI_TENANT: "true",
      OWNER_EMAILS: "owner@example.com",
      GOOGLE_CLIENT_ID: "google-client-id",
      GOOGLE_CLIENT_SECRET: "google-client-secret",
    } as Env;
    const admin = await seedIdentity(ctx.db, "@admin", "owner", undefined, "admin@example.com");
    const oldToken = "known-admin-created-builder-token-123456";
    const created = await call(app, env, "/v1/identities", {
      method: "POST",
      token: admin.token,
      body: {
        handle: "@preowner",
        email: "owner@example.com",
        role: "builder",
        token: oldToken,
      },
    });
    expect(created.status).toBe(200);
    const pre = ctx.db.one<{ id: string; token_hash: string | null; email_verified_at: string | null }>(
      "SELECT id, token_hash, email_verified_at FROM identities WHERE handle = '@preowner'",
    )!;
    expect(pre.token_hash).toBeTruthy();
    expect(pre.email_verified_at).toBeNull();
    const now = new Date().toISOString();
    ctx.db.db
      .prepare("INSERT INTO identity_sessions (token_hash, identity_id, created_at, expires_at) VALUES ('sess_pre', ?, ?, ?)")
      .run(pre.id, now, new Date(Date.now() + 86_400_000).toISOString());
    ctx.db.db
      .prepare("INSERT INTO identity_invites (code_hash, identity_id, created_by, created_at, expires_at) VALUES ('inv_pre', ?, '@admin', ?, ?)")
      .run(pre.id, now, new Date(Date.now() + 86_400_000).toISOString());
    ctx.db.db
      .prepare(
        `INSERT INTO devices
           (id, workspace_id, owner_identity_id, device_name, machine_id, os, arch, handle,
            token_hash, ops_secret_salt, connected_agents, last_seen_at, created_at, updated_at, revoked_at)
         VALUES ('dev_pre', 'workspace', ?, 'Pre Laptop', 'machine-pre', '', '', '@pre-laptop',
                 ?, 'salt', '[]', NULL, ?, ?, NULL)`,
      )
      .run(pre.id, await sha256Hex("pre-owner-device-token"), now, now);
    expect((await call(app, env, "/v1/cards", { token: oldToken })).status).toBe(200);
    const ticketRes = await call(app, env, "/v1/inbox/ws-ticket", {
      method: "POST",
      token: oldToken,
    });
    expect(ticketRes.status).toBe(200);
    const { ticket: preOwnerTicket } = (await ticketRes.json()) as { ticket: string };

    const ownerCookie = await oauthSignIn(env, "owner@example.com");
    const ownerRow = ctx.db.one<{ role: string; workspace_id: string; token_hash: string | null; email_verified_at: string | null }>(
      "SELECT role, workspace_id, token_hash, email_verified_at FROM identities WHERE email = 'owner@example.com' AND email_verified_at IS NOT NULL",
    )!;
    expect(ownerRow.role).toBe("owner");
    expect(ownerRow.workspace_id).toBe("workspace");
    expect(ownerRow.token_hash).toBeNull();
    expect(ownerRow.email_verified_at).not.toBeNull();
    expect(
      ctx.db.query("SELECT token_hash FROM identity_sessions WHERE identity_id = ?", pre.id),
    ).toHaveLength(0);
    expect(
      ctx.db.query("SELECT code_hash FROM identity_invites WHERE identity_id = ?", pre.id),
    ).toHaveLength(0);
    expect((await call(app, env, "/v1/cards", { token: oldToken })).status).toBe(401);
    expect(
      ctx.db.one<{ revoked_at: string | null }>("SELECT revoked_at FROM devices WHERE id = 'dev_pre'")?.revoked_at,
    ).not.toBeNull();
    expect(
      ctx.db.one<{ session_version: number }>("SELECT session_version FROM identities WHERE id = ?", pre.id)?.session_version,
    ).toBe(2);
    const ticketUpgrade = await call(
      app,
      env,
      `/v1/inbox/ws?handle=@preowner&ticket=${encodeURIComponent(preOwnerTicket)}`,
      { headers: { upgrade: "websocket" } },
    );
    expect(ticketUpgrade.status).toBe(401);
    expect((await call(app, env, "/v1/auth/me", { headers: { cookie: ownerCookie } })).status).toBe(200);
  });

  it("rejects owner emails for default-workspace admins and resets an unverified owner row to full view", async () => {
    const ctx = createTestContext();
    const env = {
      ...deviceEnv(ctx.env),
      HOSTED_MULTI_TENANT: "true",
      OWNER_EMAILS: "owner@example.com",
      GOOGLE_CLIENT_ID: "google-client-id",
      GOOGLE_CLIENT_SECRET: "google-client-secret",
    } as Env;
    const admin = await seedIdentity(ctx.db, "@admin", "admin", undefined, "admin@example.com");
    const spoof = await call(app, env, "/v1/identities", {
      method: "POST",
      token: admin.token,
      body: { handle: "@spoof-owner", email: "owner@example.com", role: "builder" },
    });
    expect(spoof.status).toBe(403);
    expect(((await spoof.json()) as { error: { message: string } }).error.message).toContain("reserved");

    const target = await call(app, env, "/v1/identities", {
      method: "POST",
      token: admin.token,
      body: { handle: "@target", role: "builder" },
    });
    expect(target.status).toBe(200);
    const spoofPatch = await call(app, env, "/v1/identities/@target", {
      method: "PATCH",
      token: admin.token,
      body: { email: "owner@example.com" },
    });
    expect(spoofPatch.status).toBe(403);
    expect(((await spoofPatch.json()) as { error: { message: string } }).error.message).toContain("reserved");

    const now = new Date().toISOString();
    ctx.db.db
      .prepare(
        `INSERT INTO identities
           (id, handle, email, display_name, role, board_view, workspace_id, email_verified_at, created_at, updated_at)
         VALUES ('idn_seed_owner', '@seed-owner', 'owner@example.com', 'Seed', 'admin', 'mine', 'workspace', NULL, ?, ?)`,
      )
      .run(now, now);
    const ownerCookie = await oauthSignIn(env, "owner@example.com");
    const ownerRow = ctx.db.one<{ handle: string; role: string; board_view: string; email_verified_at: string | null }>(
      "SELECT handle, role, board_view, email_verified_at FROM identities WHERE email = 'owner@example.com' AND email_verified_at IS NOT NULL",
    )!;
    expect(ownerRow).toMatchObject({
      handle: "@seed-owner",
      role: "owner",
      board_view: "full",
    });
    expect(ownerRow.email_verified_at).not.toBeNull();
    const me = await call(app, env, "/v1/auth/me", { headers: { cookie: ownerCookie } });
    expect(await me.json()).toMatchObject({ role: "owner", board_view: "full" });
  });

  it("returns 409 when an identity role changes concurrently during PATCH", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await cookieOwner(ctx, env, "@owner");
    await seedIdentity(ctx.db, "@target", "builder");
    const real = ctx.db;
    const proxyDb = {
      prepare(sql: string) {
        const stmt = real.prepare(sql);
        if (sql.includes("UPDATE identities SET") && sql.includes("AND role = ?")) {
          return {
            bind: (...values: unknown[]) => {
              const bound = stmt.bind(...values);
              return {
                execute: () => {
                  real.db
                    .prepare("UPDATE identities SET role = 'observer' WHERE handle = ?")
                    .run("@target");
                  return bound.execute();
                },
              };
            },
          };
        }
        return stmt;
      },
      batch: (statements: Array<{ execute: () => unknown }>) => real.batch(statements as never),
    };
    const concurrentEnv = { ...env, DB: proxyDb as unknown as Env["DB"] };
    const res = await call(app, concurrentEnv, "/v1/identities/@target", {
      method: "PATCH",
      headers: csrfHeaders(owner.cookie),
      body: { role: "admin" },
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      "Identity role changed concurrently",
    );
  });

  it("enforces the default per-workspace identity cap", async () => {
    const ctx = createTestContext();
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    for (let i = 0; i < 24; i += 1) {
      const res = await call(app, ctx.env, "/v1/identities", {
        method: "POST",
        token: owner.token,
        body: { handle: `@extra${i}`, role: "builder" },
      });
      expect(res.status, `create ${i}`).toBe(200);
    }
    const capped = await call(app, ctx.env, "/v1/identities", {
      method: "POST",
      token: owner.token,
      body: { handle: "@extra24", role: "builder" },
    });
    expect(capped.status).toBe(429);
    expect(((await capped.json()) as { error: { code: string } }).error.code).toBe("identity_limit_reached");
  });

  it("rejects document writes over the daily workspace byte quota without storing them", async () => {
    const ctx = createTestContext();
    const env = { ...ctx.env, WORKSPACE_DAILY_BYTES_CAP: "120" } as Env;
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    const first = await call(app, env, "/v1/documents", {
      method: "POST",
      token: owner.token,
      body: { slug: "small", title: "Small", body: "ok" },
    });
    expect(first.status).toBe(200);
    const excess = await call(app, env, "/v1/documents", {
      method: "POST",
      token: owner.token,
      body: { slug: "excess", title: "Excess", body: "x".repeat(300) },
    });
    expect(excess.status).toBe(429);
    expect(((await excess.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");
    expect(Number(excess.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(ctx.db.query("SELECT slug FROM notes ORDER BY slug")).toEqual([{ slug: "small" }]);
  });

  it("closes a user's own and device streams and blocks device tokens on board view changes", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const env = deviceEnv(ctx.env);
      const owner = await cookieOwner(ctx, env, "@owner");
      const secondOwner = await cookieOwner(ctx, env, "@owner2");
      const { device, grant } = await createDevice(env, owner.cookie);

      const ownSocketRes = await call(app, env, "/v1/inbox/ws?handle=@owner", {
        headers: { upgrade: "websocket" },
        token: owner.token,
      });
      expect(ownSocketRes.status).toBe(101);
      const deviceSocketRes = await call(
        app,
        env,
        `/v1/inbox/ws?handle=${encodeURIComponent(device.handle)}`,
        { headers: { upgrade: "websocket" }, token: grant.cloud_token },
      );
      expect(deviceSocketRes.status).toBe(101);
      const ownSocket = ctx.state.sockets[0] as FakeWebSocket;
      const deviceSocket = ctx.state.sockets[1] as FakeWebSocket;

      const moved = await call(app, env, "/v1/identities/@owner", {
        method: "PATCH",
        headers: csrfHeaders(secondOwner.cookie),
        body: { board_view: "mine" },
      });
      expect(moved.status).toBe(200);
      expect(ownSocket.closed).toEqual({ code: 4001, reason: "access changed" });
      expect(deviceSocket.closed).toEqual({ code: 4001, reason: "access changed" });
      expect((await call(app, env, "/v1/cards", { token: grant.cloud_token })).status).toBe(401);
    } finally {
      restorePair();
    }
  });

  it("cuts off both cookie sessions and device tokens when team access is set to none", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    expect((await call(app, env, "/v1/people", { method: "POST", token: owner.token, body: { name: "Asha" } })).status).toBe(200);
    const granted = await call(app, env, "/v1/team", {
      method: "POST",
      token: owner.token,
      body: { person: "Asha", view: "full" },
    });
    expect(granted.status).toBe(200);
    const member = ctx.db.one<{ id: string; handle: string; role: string }>(
      "SELECT id, handle, role FROM identities WHERE person = 'Asha' AND workspace_id = 'workspace'",
    )!;
    expect(member.role).toBe("builder");
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const cookieValue = await signCookieValue(
      JSON.stringify({ typ: "session", sub: member.id, sv: 1, exp }),
      sessionSecret,
      "session",
    );
    const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookieValue)}`;
    const deviceToken = "snxd_member_device_token_123456";
    const now = new Date().toISOString();
    ctx.db.db
      .prepare(
        `INSERT INTO devices
           (id, workspace_id, owner_identity_id, device_name, machine_id, os, arch, handle,
            token_hash, ops_secret_salt, connected_agents, last_seen_at, created_at, updated_at, revoked_at)
         VALUES ('dev_member', 'workspace', ?, 'Asha Laptop', 'machine-asha', '', '', '@asha-laptop',
                 ?, 'salt', '[]', NULL, ?, ?, NULL)`,
      )
      .run(member.id, await sha256Hex(deviceToken), now, now);

    expect((await call(app, env, "/v1/me", { headers: { cookie } })).status).toBe(200);
    expect((await call(app, env, "/v1/cards", { token: deviceToken })).status).toBe(200);

    const revoked = await call(app, env, "/v1/team", {
      method: "POST",
      token: owner.token,
      body: { person: "Asha", view: "none" },
    });
    expect(revoked.status).toBe(200);
    expect((await call(app, env, "/v1/me", { headers: { cookie } })).status).toBe(401);
    expect((await call(app, env, "/v1/cards", { token: deviceToken })).status).toBe(401);
    expect(
      ctx.db.one<{ session_version: number }>("SELECT session_version FROM identities WHERE id = ?", member.id)?.session_version,
    ).toBe(2);
    expect(
      ctx.db.one<{ revoked_at: string | null }>("SELECT revoked_at FROM devices WHERE id = 'dev_member'")?.revoked_at,
    ).not.toBeNull();
  });

  it("enforces global CSRF on cookie-authenticated mutations including logout and MCP", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await cookieOwner(ctx, env);

    const evilOrigin = await app.request(
      "/v1/identities",
      {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          origin: "https://evil.example.com",
          "content-type": "text/plain",
        },
        body: JSON.stringify({ handle: "@x", role: "builder" }),
      },
      env,
    );
    expect(evilOrigin.status).toBe(403);
    expect(((await evilOrigin.json()) as { error: { code: string } }).error.code).toBe(
      "csrf_origin_mismatch",
    );

    const missingHeader = await call(app, env, "/v1/identities", {
      method: "POST",
      headers: { cookie: owner.cookie, origin },
      body: { handle: "@x", role: "builder" },
    });
    expect(missingHeader.status).toBe(403);
    expect(((await missingHeader.json()) as { error: { code: string } }).error.code).toBe(
      "csrf_header_required",
    );

    const textPlain = await app.request(
      "/v1/identities",
      {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          origin,
          "x-snxw-csrf": "1",
          "content-type": "text/plain",
        },
        body: JSON.stringify({ handle: "@x", role: "builder" }),
      },
      env,
    );
    expect(textPlain.status).toBe(415);

    const valid = await call(app, env, "/v1/identities", {
      method: "POST",
      headers: csrfHeaders(owner.cookie),
      body: { handle: "@x", role: "builder" },
    });
    expect(valid.status).toBe(200);

    const logoutNoCsrf = await call(app, env, "/v1/auth/logout", {
      method: "POST",
      headers: { cookie: owner.cookie, origin },
    });
    expect(logoutNoCsrf.status).toBe(403);
    const logoutEvil = await call(app, env, "/v1/auth/logout", {
      method: "POST",
      headers: { cookie: owner.cookie, origin: "https://evil.example.com", "x-snxw-csrf": "1" },
    });
    expect(logoutEvil.status).toBe(403);
    const logoutOk = await call(app, env, "/v1/auth/logout", {
      method: "POST",
      headers: csrfHeaders(owner.cookie),
    });
    expect(logoutOk.status).toBe(200);

    const mcpNoCsrf = await call(app, env, "/mcp", {
      method: "POST",
      headers: { cookie: owner.cookie, origin },
      body: { jsonrpc: "2.0", id: 1, method: "ping" },
    });
    expect(mcpNoCsrf.status).toBe(403);
    const mcpOk = await call(app, env, "/mcp", {
      method: "POST",
      headers: csrfHeaders(owner.cookie),
      body: { jsonrpc: "2.0", id: 1, method: "ping" },
    });
    expect(mcpOk.status).toBe(200);
  });

  it("closes direct device sockets and WS-ticket sockets immediately on device revoke", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const env = deviceEnv(ctx.env);
      const owner = await cookieOwner(ctx, env);
      const { device, grant } = await createDevice(env, owner.cookie);

      const direct = await call(
        app,
        env,
        `/v1/inbox/ws?handle=${encodeURIComponent(device.handle)}`,
        { headers: { upgrade: "websocket" }, token: grant.cloud_token },
      );
      expect(direct.status).toBe(101);

      const ticketRes = await call(app, env, "/v1/inbox/ws-ticket", {
        method: "POST",
        token: grant.cloud_token,
      });
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      const viaTicket = await call(
        app,
        env,
        `/v1/inbox/ws?handle=${encodeURIComponent(device.handle)}&ticket=${encodeURIComponent(ticket)}`,
        { headers: { upgrade: "websocket" } },
      );
      expect(viaTicket.status).toBe(101);
      expect(ctx.state.sockets).toHaveLength(2);

      const revoked = await call(app, env, `/v1/devices/${device.id}`, {
        method: "DELETE",
        headers: csrfHeaders(owner.cookie),
      });
      expect(revoked.status).toBe(200);
      const revokeBody = (await revoked.json()) as { revoked: boolean; streams_closed: number };
      expect(revokeBody.revoked).toBe(true);
      expect(revokeBody.streams_closed).toBe(2);
      for (const socket of ctx.state.sockets as FakeWebSocket[]) {
        expect(socket.closed).toEqual({ code: 4001, reason: "access changed" });
      }
    } finally {
      restorePair();
    }
  });

  it("revokes its own device through POST /v1/devices/self/revoke with a device token", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await cookieOwner(ctx, env);
    const { grant } = await createDevice(env, owner.cookie);
    const revoked = await call(app, env, "/v1/devices/self/revoke", {
      method: "POST",
      token: grant.cloud_token,
    });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toMatchObject({ revoked: true, streams_closed: 0 });
    expect((await call(app, env, "/v1/cards", { token: grant.cloud_token })).status).toBe(401);
    const nonDevice = await call(app, env, "/v1/devices/self/revoke", {
      method: "POST",
      token: owner.token,
    });
    expect(nonDevice.status).toBe(403);
  });

  it("reuses the handle on re-login, exposes replaces_device, audits replacement, and closes old streams", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const env = deviceEnv(ctx.env);
      const owner = await cookieOwner(ctx, env);
      const first = await createDevice(env, owner.cookie, "Laptop", "machine-replace");

      const ticketRes = await call(app, env, "/v1/inbox/ws-ticket", {
        method: "POST",
        token: first.grant.cloud_token,
      });
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      const firstSocketRes = await call(
        app,
        env,
        `/v1/inbox/ws?handle=${encodeURIComponent(first.device.handle)}&ticket=${encodeURIComponent(ticket)}`,
        { headers: { upgrade: "websocket" } },
      );
      expect(firstSocketRes.status).toBe(101);
      const oldSocket = ctx.state.sockets[0] as FakeWebSocket;

      const replacement = await startDevice(env, { device_name: "Laptop v2", machine_id: "machine-replace" });
      const info = await call(
        app,
        env,
        `/v1/auth/device/info?code=${encodeURIComponent(replacement.user_code)}`,
        { headers: { cookie: owner.cookie } },
      );
      expect(info.status).toBe(200);
      expect(await info.json()).toMatchObject({
        created_at: expect.any(String),
        replaces_device: {
          id: first.device.id,
          device_name: "Laptop",
          handle: first.device.handle,
        },
      });

      const approve = await call(app, env, "/v1/auth/device/approve", {
        method: "POST",
        headers: csrfHeaders(owner.cookie),
        body: { code: replacement.user_code },
      });
      expect(approve.status).toBe(200);
      const approved = (await approve.json()) as {
        device: { id: string; handle: string };
        replaces_device: { id: string } | null;
        streams_closed: number;
      };
      expect(approved.device.handle).toBe(first.device.handle);
      expect(approved.replaces_device?.id).toBe(first.device.id);
      expect(approved.streams_closed).toBe(1);
      expect(oldSocket.closed).toEqual({ code: 4001, reason: "access changed" });
      expect(
        ctx.db.one("SELECT id FROM audit_events WHERE action = 'device.replaced' AND subject = ?", approved.device.id),
      ).toBeTruthy();
      expect((await call(app, env, "/v1/cards", { token: first.grant.cloud_token })).status).toBe(401);
      const poll = await call(app, env, "/v1/auth/device/poll", {
        method: "POST",
        body: { device_code: replacement.device_code },
      });
      expect(poll.status).toBe(200);
      const newGrant = (await poll.json()) as { cloud_token: string };
      expect((await call(app, env, "/v1/cards", { token: newGrant.cloud_token })).status).toBe(200);
    } finally {
      restorePair();
    }
  });

  it("normalizes client IPs, ignores x-forwarded-for, and caps pending device requests per IP", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    for (let i = 1; i <= 5; i += 1) {
      const res = await call(app, env, "/v1/auth/device/start", {
        method: "POST",
        headers: {
          "cf-connecting-ip": `2001:db8:abcd:1::${i}`,
          "x-forwarded-for": `203.0.113.${i}`,
        },
        body: { device_name: `Laptop ${i}`, machine_id: `machine-${i}` },
      });
      expect(res.status).toBe(200);
    }
    const capped = await call(app, env, "/v1/auth/device/start", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "2001:db8:abcd:1::99",
        "x-forwarded-for": "198.51.100.99",
      },
      body: { device_name: "Laptop 6", machine_id: "machine-6" },
    });
    expect(capped.status).toBe(429);
    expect(((await capped.json()) as { error: { code: string } }).error.code).toBe("too_many_pending");
  });

  it("caps pending device starts per IPv6 /48 bucket across /64 subnets", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    let machine = 0;
    for (let subnet = 0; subnet < 4; subnet += 1) {
      for (let host = 1; host <= 5; host += 1) {
        machine += 1;
        const res = await call(app, env, "/v1/auth/device/start", {
          method: "POST",
          headers: { "cf-connecting-ip": `2001:db8:aaaa:${subnet.toString(16)}::${host}` },
          body: { device_name: `Laptop ${machine}`, machine_id: `machine-48-${machine}` },
        });
        expect(res.status).toBe(200);
      }
    }
    const capped = await call(app, env, "/v1/auth/device/start", {
      method: "POST",
      headers: { "cf-connecting-ip": "2001:db8:aaaa:5::1" },
      body: { device_name: "Laptop 21", machine_id: "machine-48-21" },
    });
    expect(capped.status).toBe(429);
    expect(((await capped.json()) as { error: { code: string } }).error.code).toBe("too_many_pending");
  });

  it("restricts connected device listing to privileged identities", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const builder = await seedIdentity(ctx.db, "@builder", "builder");
    const listDevicesBuilder = await call(app, env, "/v1/devices", { token: builder.token });
    expect(listDevicesBuilder.status).toBe(403);
  });

  it("scopes company task backup conflicts to the workspace and reports skipped tasks", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const ownerA = await seedIdentity(ctx.db, "@owner-a", "owner");
    await ctx.db.db
      .prepare(
        "INSERT INTO workspaces (id, slug, name, sandbox_enabled, created_at, updated_at) VALUES ('ws_b','b','B',0,?,?)",
      )
      .run(new Date().toISOString(), new Date().toISOString());
    const ownerB = await seedIdentity(ctx.db, "@owner-b", "owner");
    ctx.db.db.prepare("UPDATE identities SET workspace_id = 'ws_b' WHERE handle = '@owner-b'").run();
    const backup = {
      companies: [{ id: "co_shared", name: "Acme", created_by: "@owner-a", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }],
      tasks: [{ id: "task_shared", title: "Shared task", company_id: "co_shared", created_by: "@owner-a", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }],
      updates: [],
      people: [],
    };
    const first = await call(app, env, "/v1/tasks/import", {
      method: "POST",
      token: ownerA.token,
      body: backup,
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ restored_tasks: 1, skipped: 0 });
    const second = await call(app, env, "/v1/tasks/import", {
      method: "POST",
      token: ownerB.token,
      body: backup,
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ restored_tasks: 0, skipped: 1 });
    expect(ctx.db.one<{ title: string; workspace_id: string }>("SELECT title, workspace_id FROM company_tasks WHERE id = 'task_shared'")).toEqual({
      title: "Shared task",
      workspace_id: "workspace",
    });
    const bTasks = await call(app, env, "/v1/tasks", { token: ownerB.token });
    expect(((await bTasks.json()) as { tasks: unknown[] }).tasks).toEqual([]);
  });

  it("catches up ops retention across batches for other workspaces, keeps workspace history, and prunes old daily quotas", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const now = new Date("2026-12-29T10:00:30.000Z");
    const old = new Date(now.getTime() - 31 * 86_400_000).toISOString();
    const fresh = now.toISOString();
    ctx.db.db.exec("BEGIN");
    const insert = ctx.db.db.prepare(
      `INSERT INTO ops_events (workspace_id, id, type, source, payload, received_at)
       VALUES (?, ?, 'deploy', 'test', '{}', ?)`,
    );
    for (let i = 0; i < 1205; i += 1) insert.run("ws_other", `evt_old_other_${i}`, old);
    insert.run("ws_other", "evt_fresh_other", fresh);
    insert.run("workspace", "evt_old_workspace", old);
    insert.run("workspace", "evt_fresh_workspace", fresh);
    ctx.db.db.exec("COMMIT");
    ctx.db.db
      .prepare(
        "INSERT INTO workspace_daily_quotas (workspace_id, day, ops_events, ops_bytes, updated_at) VALUES ('workspace','2026-12-01',1,1,?)",
      )
      .run(old);
    ctx.db.db
      .prepare(
        "INSERT INTO workspace_daily_quotas (workspace_id, day, ops_events, ops_bytes, updated_at) VALUES ('workspace','2026-12-29',1,1,?)",
      )
      .run(fresh);
    await worker.scheduled(
      { cron: "*/5 * * * *", scheduledTime: now.getTime(), noRetry() {} } as unknown as ScheduledController,
      env,
      { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext,
    );
    const remaining = ctx.db
      .query("SELECT id FROM ops_events ORDER BY id")
      .map((row) => (row as { id: string }).id);
    expect(remaining).toEqual(["evt_fresh_other", "evt_fresh_workspace", "evt_old_workspace"]);
    expect(ctx.db.query("SELECT day FROM workspace_daily_quotas")).toEqual([{ day: "2026-12-29" }]);
  });

  it("demoting an owner to observer closes device sockets and blocks ops ingest immediately", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const env = deviceEnv(ctx.env);
      const owner = await cookieOwner(ctx, env, "@owner");
      const secondOwner = await cookieOwner(ctx, env, "@owner2");
      const { device, grant } = await createDevice(env, owner.cookie);

      const opened = await call(
        app,
        env,
        `/v1/inbox/ws?handle=${encodeURIComponent(device.handle)}`,
        { headers: { upgrade: "websocket" }, token: grant.cloud_token },
      );
      expect(opened.status).toBe(101);
      const socket = ctx.state.sockets[0] as FakeWebSocket;

      const demote = await call(app, env, "/v1/identities/@owner", {
        method: "PATCH",
        headers: csrfHeaders(secondOwner.cookie),
        body: { role: "observer" },
      });
      expect(demote.status).toBe(200);
      expect(socket.closed).toEqual({ code: 4001, reason: "access changed" });

      const body = JSON.stringify({ events: [{ id: "evt_demoted", type: "deploy" }] });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(grant.ops_secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sigBuf = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(`${timestamp}.${body}`),
      );
      const signature = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
      const ops = await call(app, env, "/v1/ops/events", {
        method: "POST",
        token: grant.cloud_token,
        headers: { "x-ops-timestamp": timestamp, "x-ops-signature": `sha256=${signature}` },
        body: JSON.parse(body),
      });
      expect(ops.status).toBe(401);
      expect((await call(app, env, "/v1/cards", { token: grant.cloud_token })).status).toBe(401);
    } finally {
      restorePair();
    }
  });

  it("rejects workspace write bodies over 2 MiB before route handling", async () => {
    const ctx = createTestContext();
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    const res = await call(app, ctx.env, "/v1/documents", {
      method: "POST",
      token: owner.token,
      body: { title: "Huge", body: "x".repeat(2 * 1024 * 1024) },
    });
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("payload_too_large");
    expect(ctx.db.query("SELECT id FROM notes")).toHaveLength(0);
  });

  it("applies workspace write quotas to ship, company, people, and authenticated digest routes", async () => {
    const ctx = createTestContext();
    const env = { ...ctx.env, WORKSPACE_DAILY_BYTES_CAP: "1" } as Env;
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    const requests: Array<[string, string, Record<string, unknown>]> = [
      ["PUT", "/v1/ship/repos", { repo: "acme/api" }],
      ["POST", "/v1/companies", { name: "Acme" }],
      ["POST", "/v1/people", { name: "Asha" }],
      ["POST", "/v1/ops/digests", { date: "2026-12-29", title: "Daily", summary: "Summary" }],
    ];
    for (const [method, path, body] of requests) {
      const res = await call(app, env, path, { method, token: owner.token, body });
      expect(res.status, `${method} ${path}`).toBe(429);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");
    }
    expect(ctx.db.query("SELECT repo FROM repo_ship_status")).toHaveLength(0);
    expect(ctx.db.query("SELECT id FROM companies")).toHaveLength(0);
    expect(ctx.db.query("SELECT name FROM task_people")).toHaveLength(0);
    expect(ctx.db.query("SELECT id FROM ops_digests")).toHaveLength(0);
  });

  it("classifies every registered mutating /v1 route against an explicit expected table", () => {
    const safe = new Set(["GET", "HEAD", "OPTIONS", "ALL"]);
    const routes = (
      app as unknown as { routes: Array<{ method: string; path: string }> }
    ).routes.filter(
      (route) =>
        route.path.startsWith("/v1/") &&
        route.path !== "/v1/*" &&
        !safe.has(route.method.toUpperCase()),
    );
    const actual = Object.fromEntries(
      routes.map((route) => [
        `${route.method.toUpperCase()} ${route.path}`,
        classifyWorkspaceWriteRoute(route.method, route.path),
      ]),
    );
    expect(actual).toEqual({
      "DELETE /v1/cards/:id/dependencies/:blockerId": "exempt",
      "DELETE /v1/companies/:id": "exempt",
      "DELETE /v1/devices/:id": "exempt",
      "DELETE /v1/documents/:id": "exempt",
      "DELETE /v1/notes/:id": "exempt",
      "DELETE /v1/people/:name": "exempt",
      "DELETE /v1/projects/:id": "exempt",
      "DELETE /v1/schedules/:id": "exempt",
      "DELETE /v1/ship/repos": "exempt",
      "DELETE /v1/ship/repos/:repo": "exempt",
      "DELETE /v1/tasks/:id": "exempt",
      "DELETE /v1/templates/:id": "exempt",
      "DELETE /v1/work-logs/:id": "exempt",
      "PATCH /v1/cards/:id": "metered",
      "PATCH /v1/documents/:id": "metered",
      "PATCH /v1/identities/:handle": "conditional",
      "PATCH /v1/notes/:id": "metered",
      "PATCH /v1/projects/:id": "metered",
      "PATCH /v1/tasks/:id": "metered",
      "POST /v1/auth/device/approve": "metered",
      "POST /v1/auth/device/deny": "exempt",
      "POST /v1/auth/device/poll": "exempt",
      "POST /v1/auth/device/start": "exempt",
      "POST /v1/auth/logout": "exempt",
      "POST /v1/cards": "metered",
      "POST /v1/cards/:id/decision": "metered",
      "POST /v1/cards/:id/dependencies": "metered",
      "POST /v1/cards/:id/dispatch": "metered",
      "POST /v1/cards/:id/snooze": "metered",
      "POST /v1/companies": "metered",
      "POST /v1/devices/:id/revoke": "exempt",
      "POST /v1/devices/self/revoke": "exempt",
      "POST /v1/documents": "metered",
      "POST /v1/identities": "metered",
      "POST /v1/inbox/ws-ticket": "exempt",
      "POST /v1/invites/accept": "exempt",
      "POST /v1/invites/check": "exempt",
      "POST /v1/me/sign-out": "exempt",
      "POST /v1/messages": "metered",
      "POST /v1/messages/:id/ack": "metered",
      "POST /v1/notes": "metered",
      "POST /v1/notes/clip": "metered",
      "POST /v1/ops/digests": "metered",
      "POST /v1/ops/events": "exempt",
      "POST /v1/people": "metered",
      "POST /v1/presence": "exempt",
      "POST /v1/projects": "metered",
      "POST /v1/runs/:id/stop": "exempt",
      "POST /v1/sandbox/callback": "exempt",
      "POST /v1/schedules": "metered",
      "POST /v1/standards": "metered",
      "POST /v1/tasks": "metered",
      "POST /v1/tasks/:id/restore": "metered",
      "POST /v1/tasks/:id/test-result": "metered",
      "POST /v1/tasks/:id/updates": "metered",
      "POST /v1/tasks/import": "metered",
      "POST /v1/tasks/presets": "metered",
      "POST /v1/team": "conditional",
      "POST /v1/team/link": "metered",
      "POST /v1/templates": "metered",
      "POST /v1/webhooks/github": "exempt",
      "POST /v1/work-logs": "metered",
      "PUT /v1/documents/:id": "metered",
      "PUT /v1/ship/repos": "metered",
    });
    expect(QUOTA_EXEMPT_MUTATIONS.length).toBeGreaterThan(10);
  });
  it("enforces default workspace write quotas on team routes and admin identity patches while exempting owner safety actions", async () => {
    const ctx = createTestContext();
    const env = { ...ctx.env, WORKSPACE_DAILY_BYTES_CAP: "1" } as Env;
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    const admin = await seedIdentity(ctx.db, "@admin", "admin");
    await seedIdentity(ctx.db, "@target", "builder");
    const asha = await seedIdentity(ctx.db, "@asha", "builder");
    ctx.db.db
      .prepare("UPDATE identities SET person = 'Asha' WHERE handle = '@asha'")
      .run();
    expect(asha.token).toBeTruthy();

    const teamFull = await call(app, env, "/v1/team", {
      method: "POST",
      token: owner.token,
      body: { person: "Asha", view: "full" },
    });
    expect(teamFull.status).toBe(429);
    expect(((await teamFull.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");

    const teamLink = await call(app, env, "/v1/team/link", {
      method: "POST",
      token: owner.token,
      body: { person: "Asha" },
    });
    expect(teamLink.status).toBe(429);

    const adminPatch = await call(app, env, "/v1/identities/@target", {
      method: "PATCH",
      token: admin.token,
      body: { role: "observer" },
    });
    expect(adminPatch.status).toBe(429);

    const ownerDemote = await call(app, env, "/v1/identities/@target", {
      method: "PATCH",
      token: owner.token,
      body: { role: "observer" },
    });
    expect(ownerDemote.status).toBe(200);

    const ownerRevokeMissing = await call(app, env, "/v1/team", {
      method: "POST",
      token: owner.token,
      body: { person: "Nobody", view: "none" },
    });
    expect(ownerRevokeMissing.status).toBe(429);
    expect(
      ctx.db.query("SELECT id FROM audit_events WHERE action = 'team.access' AND subject = 'Nobody'"),
    ).toHaveLength(0);

    const ownerRevoke = await call(app, env, "/v1/team", {
      method: "POST",
      token: owner.token,
      body: { person: "Asha", view: "none" },
    });
    expect(ownerRevoke.status).toBe(200);
    expect(
      ctx.db.query("SELECT id FROM audit_events WHERE action = 'team.access' AND subject = '@asha'"),
    ).toHaveLength(1);
  });

  it("rejects observers before charging quota and allows owner revocations after quota exhaustion", async () => {
    const ctx = createTestContext();
    const env = { ...ctx.env, WORKSPACE_DAILY_WRITES_CAP: "1" } as Env;
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    const observer = await seedIdentity(ctx.db, "@observer", "observer");
    await seedIdentity(ctx.db, "@target", "builder");
    const ownerRow = ctx.db.one<{ id: string }>("SELECT id FROM identities WHERE handle = '@owner'")!;
    const now = new Date().toISOString();
    ctx.db.db
      .prepare(
        `INSERT INTO devices
           (id, workspace_id, owner_identity_id, device_name, machine_id, os, arch, handle,
            token_hash, ops_secret_salt, connected_agents, last_seen_at, created_at, updated_at, revoked_at)
         VALUES ('dev_quota', 'workspace', ?, 'Quota Laptop', 'machine-quota', '', '', '@quota-laptop',
                 ?, 'salt', '[]', NULL, ?, ?, NULL)`,
      )
      .run(ownerRow.id, await sha256Hex("quota-device-token"), now, now);

    const observerWrite = await call(app, env, "/v1/notes", {
      method: "POST",
      token: observer.token,
      body: { title: "No", body: "No" },
    });
    expect(observerWrite.status).toBe(403);
    expect(((await observerWrite.json()) as { error: { code: string } }).error.code).toBe("forbidden");
    expect(ctx.db.query("SELECT * FROM workspace_daily_quotas")).toHaveLength(0);

    const first = await call(app, env, "/v1/notes", {
      method: "POST",
      token: owner.token,
      body: { title: "One", body: "One" },
    });
    expect(first.status).toBe(200);
    const blocked = await call(app, env, "/v1/notes", {
      method: "POST",
      token: owner.token,
      body: { title: "Two", body: "Two" },
    });
    expect(blocked.status).toBe(429);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");

    const revoke = await call(app, env, "/v1/devices/dev_quota/revoke", {
      method: "POST",
      token: owner.token,
    });
    expect(revoke.status).toBe(200);
    const demote = await call(app, env, "/v1/identities/@target", {
      method: "PATCH",
      token: owner.token,
      body: { role: "observer" },
    });
    expect(demote.status).toBe(200);
  });

  it("defers due scheduled messages when the workspace write quota is exhausted", async () => {
    const ctx = createTestContext();
    const env = { ...ctx.env, WORKSPACE_DAILY_BYTES_CAP: "1" } as Env;
    await seedIdentity(ctx.db, "@owner", "owner");
    await seedIdentity(ctx.db, "@agent", "builder");
    const now = new Date("2026-11-25T10:00:30.000Z");
    ctx.db.db
      .prepare(
        `INSERT INTO schedules
           (id, workspace_id, name, cron, from_handle, to_handle, command, body, enabled, next_run_at, last_run_at, created_by, created_at, updated_at)
         VALUES ('sch_quota', 'workspace', 'quota', '* * * * *', '@owner', '@agent', NULL, 'tick', 1, '2026-11-25T10:00:00.000Z', NULL, '@owner', ?, ?)`,
      )
      .run(now.toISOString(), now.toISOString());
    const result = await runDueSchedules(env, now);
    expect(result.fired).toBe(0);
    expect(ctx.db.query("SELECT seq FROM messages")).toHaveLength(0);
    const row = ctx.db.one<{ next_run_at: string; last_run_at: string | null }>(
      "SELECT next_run_at, last_run_at FROM schedules WHERE id = 'sch_quota'",
    )!;
    expect(row.next_run_at).toBe("2026-11-25T10:01:00.000Z");
    expect(row.last_run_at).toBeNull();
  });

  it("enforces the workspace identity cap when creating a team member", async () => {
    const ctx = createTestContext();
    const env = { ...ctx.env, MAX_IDENTITIES_PER_WORKSPACE: "1" } as Env;
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    const person = await call(app, env, "/v1/people", {
      method: "POST",
      token: owner.token,
      body: { name: "Asha" },
    });
    expect(person.status).toBe(200);
    const member = await call(app, env, "/v1/team", {
      method: "POST",
      token: owner.token,
      body: { person: "Asha", view: "mine" },
    });
    expect(member.status).toBe(429);
    expect(((await member.json()) as { error: { code: string } }).error.code).toBe("identity_limit_reached");
  });

  it("closes an admin socket subscribed to another handle immediately on demotion", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const env = deviceEnv(ctx.env);
      const owner = await seedIdentity(ctx.db, "@owner", "owner");
      const admin = await seedIdentity(ctx.db, "@admin", "admin");
      const opened = await call(app, env, "/v1/inbox/ws?handle=@owner", {
        headers: { upgrade: "websocket" },
        token: admin.token,
      });
      expect(opened.status).toBe(101);
      const socket = ctx.state.sockets[0] as FakeWebSocket;
      const demoted = await call(app, env, "/v1/identities/@admin", {
        method: "PATCH",
        token: owner.token,
        body: { role: "observer" },
      });
      expect(demoted.status).toBe(200);
      expect(socket.closed).toEqual({ code: 4001, reason: "access changed" });
    } finally {
      restorePair();
    }
  });

  it("closes a member's device socket when team access is downgraded", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const env = deviceEnv(ctx.env);
      const owner = await seedIdentity(ctx.db, "@owner", "owner");
      const member = await seedIdentity(ctx.db, "@member", "builder");
      const memberRow = ctx.db.one<{ id: string }>("SELECT id FROM identities WHERE handle = '@member'")!;
      ctx.db.db
        .prepare("UPDATE identities SET person = 'Asha', board_view = 'full' WHERE id = ?")
        .run(memberRow.id);
      const now = new Date().toISOString();
      const deviceToken = "snxd_member_downgrade_token_123456";
      ctx.db.db
        .prepare(
          `INSERT INTO devices
             (id, workspace_id, owner_identity_id, device_name, machine_id, os, arch, handle,
              token_hash, ops_secret_salt, connected_agents, last_seen_at, created_at, updated_at, revoked_at)
           VALUES ('dev_downgrade', 'workspace', ?, 'Asha Laptop', 'machine-asha', '', '', '@asha-laptop',
                   ?, 'salt', '[]', NULL, ?, ?, NULL)`,
        )
        .run(memberRow.id, await sha256Hex(deviceToken), now, now);
      const opened = await call(app, env, "/v1/inbox/ws?handle=@asha-laptop", {
        headers: { upgrade: "websocket" },
        token: deviceToken,
      });
      expect(opened.status).toBe(101);
      const socket = ctx.state.sockets[0] as FakeWebSocket;
      expect(member.handle).toBe("@member");
      const downgraded = await call(app, env, "/v1/team", {
        method: "POST",
        token: owner.token,
        body: { person: "Asha", view: "mine" },
      });
      expect(downgraded.status).toBe(200);
      expect(socket.closed).toEqual({ code: 4001, reason: "access changed" });
    } finally {
      restorePair();
    }
  });

  it("rejects a WS ticket minted before team access is set to none", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    const member = await seedIdentity(ctx.db, "@member", "builder");
    const memberRow = ctx.db.one<{ id: string }>("SELECT id FROM identities WHERE handle = '@member'")!;
    ctx.db.db.prepare("UPDATE identities SET person = 'Asha' WHERE id = ?").run(memberRow.id);
    const ticketRes = await call(app, env, "/v1/inbox/ws-ticket", {
      method: "POST",
      token: member.token,
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const revoked = await call(app, env, "/v1/team", {
      method: "POST",
      token: owner.token,
      body: { person: "Asha", view: "none" },
    });
    expect(revoked.status).toBe(200);
    const upgrade = await call(
      app,
      env,
      `/v1/inbox/ws?handle=${encodeURIComponent(member.handle)}&ticket=${encodeURIComponent(ticket)}`,
      { headers: { upgrade: "websocket" } },
    );
    expect(upgrade.status).toBe(401);
    expect(
      ctx.db.one<{ session_version: number }>("SELECT session_version FROM identities WHERE id = ?", memberRow.id)
        ?.session_version,
    ).toBe(2);
  });

  it("returns 200 rather than 409 when the hub is unavailable during identity demotion", async () => {
    const ctx = createTestContext();
    const baseEnv = deviceEnv(ctx.env);
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    await seedIdentity(ctx.db, "@target", "builder");
    const originalName = baseEnv.WORKSPACE_HUB.idFromName("workspace");
    const baseHub = baseEnv.WORKSPACE_HUB.get(originalName);
    const flakyHub = {
      idFromName: (name: string) => baseEnv.WORKSPACE_HUB.idFromName(name),
      get: () => ({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === "DELETE") throw new Error("hub unavailable");
          return baseHub.fetch(input as never, init as never);
        },
      }),
    };
    const env = {
      ...baseEnv,
      WORKSPACE_HUB: flakyHub as unknown as Env["WORKSPACE_HUB"],
    } as Env;
    const res = await call(app, env, "/v1/identities/@target", {
      method: "PATCH",
      token: owner.token,
      body: { role: "observer" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ streams_error: true });
    expect(
      ctx.db.one<{ role: string }>("SELECT role FROM identities WHERE handle = '@target'")?.role,
    ).toBe("observer");
  });

  it("does not audit nonexistent project deletes and caps project ids", async () => {
    const ctx = createTestContext();
    const env = { ...ctx.env, WORKSPACE_DAILY_WRITES_CAP: "1" } as Env;
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    const note = await call(app, env, "/v1/notes", {
      method: "POST",
      token: owner.token,
      body: { title: "Fill", body: "Fill" },
    });
    expect(note.status).toBe(200);
    const blocked = await call(app, env, "/v1/notes", {
      method: "POST",
      token: owner.token,
      body: { title: "Blocked", body: "Blocked" },
    });
    expect(blocked.status).toBe(429);

    const missing = await call(app, env, "/v1/projects/missing-project", {
      method: "DELETE",
      token: owner.token,
    });
    expect(missing.status).toBe(404);
    expect(ctx.db.query("SELECT id FROM audit_events WHERE action = 'project.delete'")).toHaveLength(0);

    const huge = await call(app, env, `/v1/projects/${"x".repeat(14 * 1024)}`, {
      method: "DELETE",
      token: owner.token,
    });
    expect(huge.status).toBe(400);
    expect(ctx.db.query("SELECT id FROM audit_events WHERE action = 'project.delete'")).toHaveLength(0);

    const now = new Date().toISOString();
    ctx.db.db
      .prepare(
        "INSERT INTO projects (id, workspace_id, slug, name, created_at, updated_at) VALUES ('prj_live', 'workspace', 'live', 'Live', ?, ?)",
      )
      .run(now, now);
    const deleted = await call(app, env, "/v1/projects/prj_live", {
      method: "DELETE",
      token: owner.token,
    });
    expect(deleted.status).toBe(200);
    expect(
      ctx.db.query<{ subject: string }>(
        "SELECT subject FROM audit_events WHERE action = 'project.delete'",
      ),
    ).toEqual([{ subject: "prj_live" }]);
  });

  it("does not write repeated device revoke audits for already-revoked devices", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await cookieOwner(ctx, env);
    const { device } = await createDevice(env, owner.cookie);
    const auditCount = () =>
      ctx.db.query(
        "SELECT id FROM audit_events WHERE action = 'device.revoked' AND subject = ?",
        device.id,
      ).length;
    expect(auditCount()).toBe(0);

    const first = await call(app, env, `/v1/devices/${device.id}/revoke`, {
      method: "POST",
      token: owner.token,
    });
    expect(first.status).toBe(200);
    expect(auditCount()).toBe(1);

    const second = await call(app, env, `/v1/devices/${device.id}/revoke`, {
      method: "POST",
      token: owner.token,
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ revoked: true });
    expect(auditCount()).toBe(1);

    const third = await call(app, env, `/v1/devices/${device.id}`, {
      method: "DELETE",
      token: owner.token,
    });
    expect(third.status).toBe(200);
    expect(auditCount()).toBe(1);
  });

  it("meters no-op and promotion identity patches and only exempts strict owner demotions", async () => {
    const ctx = createTestContext();
    const env = { ...ctx.env, WORKSPACE_DAILY_BYTES_CAP: "1" } as Env;
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    await seedIdentity(ctx.db, "@target", "builder");
    await seedIdentity(ctx.db, "@viewer", "builder");

    for (const body of [
      { role: "builder" },
      { role: "admin" },
      { token: "new-rotated-token-123456" },
      { display_name: "Changed" },
    ]) {
      const res = await call(app, env, "/v1/identities/@target", {
        method: "PATCH",
        token: owner.token,
        body,
      });
      expect(res.status, JSON.stringify(body)).toBe(429);
    }

    const roleDrop = await call(app, env, "/v1/identities/@target", {
      method: "PATCH",
      token: owner.token,
      body: { role: "observer" },
    });
    expect(roleDrop.status).toBe(200);
    const viewDrop = await call(app, env, "/v1/identities/@viewer", {
      method: "PATCH",
      token: owner.token,
      body: { board_view: "mine" },
    });
    expect(viewDrop.status).toBe(200);

    const ghost = await call(app, env, "/v1/team", {
      method: "POST",
      token: owner.token,
      body: { person: "Ghost", view: "none" },
    });
    expect(ghost.status).toBe(429);
    expect(ctx.db.query("SELECT id FROM audit_events WHERE action = 'team.access'")).toHaveLength(0);

    const ghostAllowed = await call(app, ctx.env, "/v1/team", {
      method: "POST",
      token: owner.token,
      body: { person: "Ghost", view: "none" },
    });
    expect(ghostAllowed.status).toBe(200);
    expect(ctx.db.query("SELECT id FROM audit_events WHERE action = 'team.access'")).toHaveLength(0);
  });

  it("meters device approval and enforces the active device cap with same-machine replacement", async () => {
    const ctx = createTestContext();
    const base = deviceEnv(ctx.env);
    const owner = await cookieOwner(ctx, base);
    const decisionEnv = { ...base, WORKSPACE_DAILY_BYTES_CAP: "1" } as Env;
    const pending = await startDevice(decisionEnv, {
      device_name: "Quota Laptop",
      machine_id: "machine-quota",
    });
    const denied = await call(app, decisionEnv, "/v1/auth/device/approve", {
      method: "POST",
      headers: csrfHeaders(owner.cookie),
      body: { code: pending.user_code },
    });
    expect(denied.status).toBe(429);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");

    const ctx2 = createTestContext();
    const base2 = deviceEnv(ctx2.env);
    const owner2 = await cookieOwner(ctx2, base2);
    const capEnv = { ...base2, MAX_DEVICES_PER_WORKSPACE: "1" } as Env;
    await createDevice(capEnv, owner2.cookie, "Laptop", "machine-a");
    const second = await startDevice(capEnv, {
      device_name: "Desktop",
      machine_id: "machine-b",
    });
    const deniedCap = await call(app, capEnv, "/v1/auth/device/approve", {
      method: "POST",
      headers: csrfHeaders(owner2.cookie),
      body: { code: second.user_code },
    });
    expect(deniedCap.status).toBe(429);
    expect(((await deniedCap.json()) as { error: { code: string } }).error.code).toBe(
      "device_limit_reached",
    );
    const replacement = await startDevice(capEnv, {
      device_name: "Laptop 2",
      machine_id: "machine-a",
    });
    const approved = await call(app, capEnv, "/v1/auth/device/approve", {
      method: "POST",
      headers: csrfHeaders(owner2.cookie),
      body: { code: replacement.user_code },
    });
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ approved: true });
  });

  it("commits team revocation audit atomically and reports stream close failures without 500", async () => {
    const ctx = createTestContext();
    const base = deviceEnv(ctx.env);
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    const member = await seedIdentity(ctx.db, "@member", "builder");
    const memberRow = ctx.db.one<{ id: string }>("SELECT id FROM identities WHERE handle = '@member'")!;
    ctx.db.db.prepare("UPDATE identities SET person = 'Asha' WHERE id = ?").run(memberRow.id);
    expect(member.token).toBeTruthy();
    const originalName = base.WORKSPACE_HUB.idFromName("workspace");
    const baseHub = base.WORKSPACE_HUB.get(originalName);
    const flakyHub = {
      idFromName: (name: string) => base.WORKSPACE_HUB.idFromName(name),
      get: () => ({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === "DELETE") throw new Error("hub unavailable");
          return baseHub.fetch(input as never, init as never);
        },
      }),
    };
    const env = {
      ...base,
      WORKSPACE_HUB: flakyHub as unknown as Env["WORKSPACE_HUB"],
    } as Env;
    const res = await call(app, env, "/v1/team", {
      method: "POST",
      token: owner.token,
      body: { person: "Asha", view: "none" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      streams_error: true,
      member: { status: "none" },
    });
    expect(
      ctx.db.query("SELECT id FROM audit_events WHERE action = 'team.access' AND subject = '@member'"),
    ).toHaveLength(1);
    expect(
      ctx.db.one<{ session_version: number; token_hash: string | null }>(
        "SELECT session_version, token_hash FROM identities WHERE id = ?",
        memberRow.id,
      ),
    ).toEqual({ session_version: 2, token_hash: null });
  });

  it("clears a member's static token immediately when team access is set to none", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    const member = await seedIdentity(ctx.db, "@member", "builder");
    const memberRow = ctx.db.one<{ id: string }>("SELECT id FROM identities WHERE handle = '@member'")!;
    ctx.db.db.prepare("UPDATE identities SET person = 'Asha' WHERE id = ?").run(memberRow.id);
    expect((await call(app, env, "/v1/cards", { token: member.token })).status).toBe(200);
    const revoked = await call(app, env, "/v1/team", {
      method: "POST",
      token: owner.token,
      body: { person: "Asha", view: "none" },
    });
    expect(revoked.status).toBe(200);
    expect((await call(app, env, "/v1/cards", { token: member.token })).status).toBe(401);
    expect(
      ctx.db.one<{ token_hash: string | null }>(
        "SELECT token_hash FROM identities WHERE id = ?",
        memberRow.id,
      )?.token_hash,
    ).toBeNull();
  });

  it("closes an open member WebSocket when access is set to none after sign-out", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const env = deviceEnv(ctx.env);
      const owner = await seedIdentity(ctx.db, "@owner", "owner");
      expect(
        (
          await call(app, env, "/v1/people", {
            method: "POST",
            token: owner.token,
            body: { name: "Asha" },
          })
        ).status,
      ).toBe(200);
      const granted = await call(app, env, "/v1/team", {
        method: "POST",
        token: owner.token,
        body: { person: "Asha", view: "full" },
      });
      expect(granted.status).toBe(200);
      const { invite } = (await granted.json()) as { invite: { code: string } };
      const accepted = await call(app, env, "/v1/invites/accept", {
        method: "POST",
        body: { code: invite.code },
      });
      expect(accepted.status).toBe(200);
      const { token } = (await accepted.json()) as { token: string };
      const member = ctx.db.one<{ id: string; handle: string }>(
        "SELECT id, handle FROM identities WHERE person = 'Asha' AND workspace_id = 'workspace'",
      )!;
      const opened = await call(app, env, `/v1/inbox/ws?handle=${encodeURIComponent(member.handle)}`, {
        headers: { upgrade: "websocket" },
        token,
      });
      expect(opened.status).toBe(101);
      const socket = ctx.state.sockets[0] as FakeWebSocket;
      expect(
        (
          await call(app, env, "/v1/me/sign-out", {
            method: "POST",
            token,
          })
        ).status,
      ).toBe(200);
      const revoked = await call(app, env, "/v1/team", {
        method: "POST",
        token: owner.token,
        body: { person: "Asha", view: "none" },
      });
      expect(revoked.status).toBe(200);
      expect(socket.closed).toEqual({ code: 4001, reason: "access changed" });
      expect(
        ctx.db.query(
          "SELECT id FROM audit_events WHERE action = 'team.access' AND subject = ? AND detail LIKE '%none%'",
          member.handle,
        ),
      ).toHaveLength(0);
    } finally {
      restorePair();
    }
  });

  it("retries team revocation after a hub failure without adding audit rows", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const base = deviceEnv(ctx.env);
      const owner = await seedIdentity(ctx.db, "@owner", "owner");
      const member = await seedIdentity(ctx.db, "@member", "builder");
      const memberRow = ctx.db.one<{ id: string }>("SELECT id FROM identities WHERE handle = '@member'")!;
      ctx.db.db.prepare("UPDATE identities SET person = 'Asha' WHERE id = ?").run(memberRow.id);
      const opened = await call(app, base, "/v1/inbox/ws?handle=@member", {
        headers: { upgrade: "websocket" },
        token: member.token,
      });
      expect(opened.status).toBe(101);
      const socket = ctx.state.sockets[0] as FakeWebSocket;

      const originalName = base.WORKSPACE_HUB.idFromName("workspace");
      const baseHub = base.WORKSPACE_HUB.get(originalName);
      const flakyHub = {
        idFromName: (name: string) => base.WORKSPACE_HUB.idFromName(name),
        get: () => ({
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            if (init?.method === "DELETE") throw new Error("hub unavailable");
            return baseHub.fetch(input as never, init as never);
          },
        }),
      };
      const flakyEnv = {
        ...base,
        WORKSPACE_DAILY_BYTES_CAP: "1",
        WORKSPACE_HUB: flakyHub as unknown as Env["WORKSPACE_HUB"],
      } as Env;
      const first = await call(app, flakyEnv, "/v1/team", {
        method: "POST",
        token: owner.token,
        body: { person: "Asha", view: "none" },
      });
      expect(first.status).toBe(200);
      expect(await first.json()).toMatchObject({ streams_error: true });
      expect(socket.closed).toBeNull();
      const auditCount = () =>
        ctx.db.query(
          "SELECT id FROM audit_events WHERE action = 'team.access' AND subject = '@member'",
        ).length;
      expect(auditCount()).toBe(1);

      const retryEnv = { ...base, WORKSPACE_DAILY_BYTES_CAP: "1" } as Env;
      const second = await call(app, retryEnv, "/v1/team", {
        method: "POST",
        token: owner.token,
        body: { person: "Asha", view: "none" },
      });
      expect(second.status).toBe(200);
      expect(socket.closed).toEqual({ code: 4001, reason: "access changed" });
      expect(auditCount()).toBe(1);
    } finally {
      restorePair();
    }
  });

  it("rejects an active signed session cookie after a demoted member is set to none", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    await seedIdentity(ctx.db, "@member", "admin");
    const memberRow = ctx.db.one<{ id: string }>("SELECT id FROM identities WHERE handle = '@member'")!;
    ctx.db.db
      .prepare("UPDATE identities SET person = 'Asha', token_hash = NULL WHERE id = ?")
      .run(memberRow.id);
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const cookieValue = await signCookieValue(
      JSON.stringify({ typ: "session", sub: memberRow.id, sv: 1, exp }),
      sessionSecret,
      "session",
    );
    const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookieValue)}`;
    const demoted = await call(app, env, "/v1/identities/@member", {
      method: "PATCH",
      token: owner.token,
      body: { role: "builder" },
    });
    expect(demoted.status).toBe(200);
    expect((await call(app, env, "/v1/me", { headers: { cookie } })).status).toBe(200);
    const revoked = await call(app, env, "/v1/team", {
      method: "POST",
      token: owner.token,
      body: { person: "Asha", view: "none" },
    });
    expect(revoked.status).toBe(200);
    expect((await call(app, env, "/v1/me", { headers: { cookie } })).status).toBe(401);
  });

  it("blocks an admin from deleting an owner's linked person identity", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    const admin = await seedIdentity(ctx.db, "@admin", "admin");
    const ownerRow = ctx.db.one<{ id: string }>("SELECT id FROM identities WHERE handle = '@owner'")!;
    ctx.db.db.prepare("UPDATE identities SET person = 'Boss' WHERE id = ?").run(ownerRow.id);
    expect(
      (
        await call(app, env, "/v1/people", {
          method: "POST",
          token: admin.token,
          body: { name: "Boss" },
        })
      ).status,
    ).toBe(200);
    const denied = await call(app, env, `/v1/people/${encodeURIComponent("Boss")}`, {
      method: "DELETE",
      token: admin.token,
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe("forbidden");
    const ownerDenied = await call(app, env, `/v1/people/${encodeURIComponent("Boss")}`, {
      method: "DELETE",
      token: owner.token,
    });
    expect(ownerDenied.status).toBe(403);
    expect(
      ctx.db.one<{ person: string | null }>("SELECT person FROM identities WHERE id = ?", ownerRow.id)?.person,
    ).toBe("Boss");
    expect(ctx.db.query("SELECT name FROM task_people WHERE name = 'Boss'")).toHaveLength(1);
    expect((await call(app, env, "/v1/cards", { token: owner.token })).status).toBe(200);
  });

  it("enforces the active device cap atomically across concurrent approvals", async () => {
    const ctx = createTestContext();
    const env = { ...deviceEnv(ctx.env), MAX_DEVICES_PER_WORKSPACE: "1" } as Env;
    const owner = await cookieOwner(ctx, env);
    const first = await startDevice(env, { device_name: "Laptop A", machine_id: "machine-c1" });
    const second = await startDevice(env, { device_name: "Laptop B", machine_id: "machine-c2" });
    const [one, two] = await Promise.all([
      call(app, env, "/v1/auth/device/approve", {
        method: "POST",
        headers: csrfHeaders(owner.cookie),
        body: { code: first.user_code },
      }),
      call(app, env, "/v1/auth/device/approve", {
        method: "POST",
        headers: csrfHeaders(owner.cookie),
        body: { code: second.user_code },
      }),
    ]);
    expect([one.status, two.status].sort()).toEqual([200, 429]);
    const failed = one.status === 429 ? one : two;
    expect(((await failed.json()) as { error: { code: string } }).error.code).toBe(
      "device_limit_reached",
    );
    expect(
      ctx.db.query("SELECT id FROM devices WHERE workspace_id = 'workspace' AND revoked_at IS NULL"),
    ).toHaveLength(1);
  });
});
