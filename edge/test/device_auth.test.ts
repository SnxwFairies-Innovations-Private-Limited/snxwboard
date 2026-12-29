import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { SESSION_COOKIE_NAME, sha256Hex, signCookieValue } from "../src/auth";
import { deriveDeviceOpsSecret, normalizeUserCode } from "../src/device_auth";
import type { Env } from "../src/types";
import { call, createTestContext, seedIdentity, type TestContext } from "./harness";

const origin = "https://board.example.com";
const sessionSecret = "test-session-secret-device-auth";

function deviceEnv(env: Env): Env {
  return { ...env, SESSION_SECRET: sessionSecret, WEB_APP_URL: origin };
}

async function cookieSession(
  db: TestContext["db"],
  handle: string,
  role: "owner" | "admin" | "builder" | "observer",
): Promise<{ token: string; cookie: string; id: string }> {
  const seeded = await seedIdentity(db, handle, role, undefined, `${handle.slice(1)}@example.com`);
  const row = db.one<{ id: string }>("SELECT id FROM identities WHERE handle = ?", handle)!;
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const value = await signCookieValue(JSON.stringify({ typ: "session", sub: row.id, sv: 1, exp }), sessionSecret, "session");
  return {
    token: seeded.token,
    id: row.id,
    cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
  };
}

function csrfHeaders(cookie: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    cookie,
    origin,
    "x-snxw-csrf": "1",
    ...extra,
  };
}

async function startDevice(
  env: Env,
  overrides: Record<string, unknown> = {},
): Promise<{
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}> {
  const res = await call(app, env, "/v1/auth/device/start", {
    method: "POST",
    body: {
      device_name: "Workstation",
      machine_id: "machine-1",
      os: "linux",
      arch: "amd64",
      ...overrides,
    },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
  };
}

async function pollDevice(env: Env, deviceCode: string): Promise<Response> {
  return call(app, env, "/v1/auth/device/poll", {
    method: "POST",
    body: { device_code: deviceCode },
  });
}

interface DeviceGrant {
  cloud_url: string;
  cloud_token: string;
  ops_secret: string;
  handle: string;
  machine_id: string;
  device_id: string;
  workspace_id: string;
}

async function createDevice(
  env: Env,
  ownerCookie: string,
  deviceName: string,
  machineId: string,
): Promise<{ grant: DeviceGrant; device: Record<string, unknown>; start: Awaited<ReturnType<typeof startDevice>> }> {
  const start = await startDevice(env, { device_name: deviceName, machine_id: machineId });
  const approve = await call(app, env, "/v1/auth/device/approve", {
    method: "POST",
    headers: csrfHeaders(ownerCookie),
    body: { code: start.user_code },
  });
  expect(approve.status).toBe(200);
  const approved = (await approve.json()) as { approved: boolean; device: Record<string, unknown> };
  const poll = await pollDevice(env, start.device_code);
  expect(poll.status).toBe(200);
  const grant = (await poll.json()) as DeviceGrant;
  return { grant, device: approved.device, start };
}

describe("RFC 8628 device authorization", () => {
  it("completes start -> info -> approve -> single-use poll and stores no plaintext secrets", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await cookieSession(ctx.db, "@owner", "owner");

    const start = await startDevice(env);
    expect(start.device_code).toMatch(/^[0-9a-f]{64}$/);
    expect(start.user_code).toMatch(/^SNXW-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
    expect(start.verification_uri).toBe(`${origin}/device`);
    expect(start.verification_uri_complete).toBe(`${origin}/device?code=${encodeURIComponent(start.user_code)}`);
    expect(start.expires_in).toBe(600);
    expect(start.interval).toBe(5);

    const normalized = normalizeUserCode(start.user_code)!;
    const requestRow = ctx.db.one<Record<string, unknown>>("SELECT * FROM device_auth_requests");
    expect(requestRow?.device_code_hash).toBe(await sha256Hex(start.device_code));
    expect(requestRow?.user_code_hash).toBe(await sha256Hex(normalized));
    expect(requestRow?.device_code_hash).not.toBe(start.device_code);
    expect(requestRow?.user_code_hash).not.toBe(start.user_code);
    expect(requestRow?.grant_ciphertext).toBeNull();
    expect(requestRow?.status).toBe("pending");

    const info = await call(app, env, `/v1/auth/device/info?code=${encodeURIComponent(start.user_code)}`, {
      headers: { cookie: owner.cookie },
    });
    expect(info.status).toBe(200);
    const infoBody = (await info.json()) as {
      device_name: string;
      machine_id: string;
      os: string;
      arch: string;
      status: string;
      scopes: string[];
    };
    expect(infoBody).toMatchObject({
      device_name: "Workstation",
      machine_id: "machine-1",
      os: "linux",
      arch: "amd64",
      status: "pending",
    });
    expect(infoBody.scopes).toEqual([
      "presence",
      "ops_events",
      "inbox_sync",
      "mcp_read_write",
      "standards_read",
    ]);

    const approve = await call(app, env, "/v1/auth/device/approve", {
      method: "POST",
      headers: csrfHeaders(owner.cookie),
      body: { code: start.user_code },
    });
    expect(approve.status).toBe(200);
    const approveBody = (await approve.json()) as {
      approved: boolean;
      device: { id: string; handle: string; workspace_id: string; device_name: string; machine_id: string };
    };
    expect(approveBody.approved).toBe(true);
    expect(approveBody.device.id).toMatch(/^dev_/);
    expect(approveBody.device.handle.startsWith("@owner-")).toBe(true);
    expect(approveBody.device.workspace_id).toBe("workspace");
    expect(approveBody.device.device_name).toBe("Workstation");
    expect(approveBody.device.machine_id).toBe("machine-1");

    const secondApprove = await call(app, env, "/v1/auth/device/approve", {
      method: "POST",
      headers: csrfHeaders(owner.cookie),
      body: { code: start.user_code },
    });
    expect(secondApprove.status).toBe(409);
    expect(((await secondApprove.json()) as { error: { code: string } }).error.code).toBe("already_handled");
    expect(ctx.db.query("SELECT * FROM devices")).toHaveLength(1);

    const poll = await pollDevice(env, start.device_code);
    expect(poll.status).toBe(200);
    expect(poll.headers.get("cache-control")).toBe("no-store");
    const grant = (await poll.json()) as DeviceGrant;
    expect(grant.cloud_token).toMatch(/^snxd_[0-9a-f]{64}$/);
    expect(grant.ops_secret).toMatch(/^[0-9a-f]{64}$/);
    expect(grant.device_id).toBe(approveBody.device.id);
    expect(grant.handle).toBe(approveBody.device.handle);
    expect(grant.machine_id).toBe("machine-1");
    expect(grant.workspace_id).toBe("workspace");
    expect(grant.cloud_url).toBeTruthy();

    const consumedRow = ctx.db.one<Record<string, unknown>>("SELECT * FROM device_auth_requests");
    expect(consumedRow?.status).toBe("consumed");
    expect(consumedRow?.grant_ciphertext).toBeNull();
    expect(consumedRow?.consumed_at).toBeTruthy();

    const deviceRow = ctx.db.one<{
      token_hash: string;
      ops_secret_salt: string;
      handle: string;
      id: string;
    }>("SELECT * FROM devices WHERE id = ?", grant.device_id)!;
    expect(deviceRow.token_hash).toBe(await sha256Hex(grant.cloud_token));
    expect(JSON.stringify(deviceRow)).not.toContain(grant.cloud_token);
    expect(JSON.stringify(deviceRow)).not.toContain(grant.ops_secret);
    expect(await deriveDeviceOpsSecret(env, { id: deviceRow.id, ops_secret_salt: deviceRow.ops_secret_salt })).toBe(
      grant.ops_secret,
    );

    const replay = await pollDevice(env, start.device_code);
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { error: { code: string } }).error.code).toBe("expired_token");

    const me = await call(app, env, "/v1/auth/me", { token: grant.cloud_token });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      authenticated: true,
      role: "builder",
      handle: grant.handle,
      workspace_id: "workspace",
      device_id: grant.device_id,
      device_name: "Workstation",
      auth_method: "device",
      mcp_url: "https://mcp.snxwboard.app/mcp",
      hosted_multi_tenant: false,
    });

    const cardRes = await call(app, env, "/v1/cards", {
      method: "POST",
      token: grant.cloud_token,
      body: { title: "Device-created card" },
    });
    expect(cardRes.status).toBe(200);
    const card = ((await cardRes.json()) as { card: { id: string } }).card;
    for (const [path, body] of [
      [`/v1/cards/${card.id}/decision`, { action: "approve" }],
      ["/v1/standards", { title: "nope", body: "nope" }],
      ["/v1/auth/device/approve", { code: start.user_code }],
      [`/v1/devices/${grant.device_id}/revoke`, {}],
    ] as const) {
      const denied = await call(app, env, path, {
        method: "POST",
        token: grant.cloud_token,
        body,
      });
      expect(denied.status, path).toBe(403);
    }
    const deviceInfo = await call(app, env, `/v1/auth/device/info?code=${encodeURIComponent(start.user_code)}`, {
      token: grant.cloud_token,
    });
    expect(deviceInfo.status).toBe(403);
    expect(((await deviceInfo.json()) as { error: { code: string } }).error.code).toBe(
      "interactive_session_required",
    );

    const devices = await call(app, env, "/v1/devices", { headers: { cookie: owner.cookie } });
    expect(devices.status).toBe(200);
    const devicesText = await devices.text();
    expect(devicesText).not.toContain(grant.cloud_token);
    expect(devicesText).not.toContain(grant.ops_secret);
    expect(devicesText).not.toContain(deviceRow.token_hash);
    expect(devicesText).not.toContain(deviceRow.ops_secret_salt);
    const devicesBody = JSON.parse(devicesText) as { devices: Array<{ id: string; handle: string }> };
    expect(devicesBody.devices).toHaveLength(1);
    expect(devicesBody.devices[0]?.id).toBe(grant.device_id);
  });

  it("enforces pending/slow_down, deny, expiry cleanup, and fails closed without a server key", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await cookieSession(ctx.db, "@owner", "owner");

    const first = await startDevice(env);
    const pending = await pollDevice(env, first.device_code);
    expect(pending.status).toBe(400);
    expect(await pending.json()).toMatchObject({
      error: { code: "authorization_pending", interval: 5 },
    });

    const tooFast = await pollDevice(env, first.device_code);
    expect(tooFast.status).toBe(400);
    expect(await tooFast.json()).toMatchObject({
      error: { code: "slow_down", interval: 10 },
    });
    const rowBefore = ctx.db.one<{ interval_sec: number; last_polled_at: string | null }>(
      "SELECT interval_sec, last_polled_at FROM device_auth_requests WHERE device_code_hash = ?",
      await sha256Hex(first.device_code),
    )!;
    const slowRow = ctx.db.one<{ interval_sec: number; last_polled_at: string | null }>(
      "SELECT interval_sec, last_polled_at FROM device_auth_requests WHERE device_code_hash = ?",
      await sha256Hex(first.device_code),
    )!;
    expect(slowRow.interval_sec).toBe(5);
    expect(slowRow.last_polled_at).toBe(rowBefore.last_polled_at);
    expect(rowBefore.last_polled_at).toBeTruthy();

    ctx.db.db
      .prepare("UPDATE device_auth_requests SET last_polled_at = ? WHERE device_code_hash = ?")
      .run(new Date(Date.now() - 20_000).toISOString(), await sha256Hex(first.device_code));
    const approve = await call(app, env, "/v1/auth/device/approve", {
      method: "POST",
      headers: csrfHeaders(owner.cookie),
      body: { code: first.user_code },
    });
    expect(approve.status).toBe(200);
    const approvedPoll = await pollDevice(env, first.device_code);
    expect(approvedPoll.status).toBe(200);

    const deniedStart = await startDevice(env, { machine_id: "machine-deny" });
    const deny = await call(app, env, "/v1/auth/device/deny", {
      method: "POST",
      headers: csrfHeaders(owner.cookie),
      body: { code: deniedStart.user_code },
    });
    expect(deny.status).toBe(200);
    expect(await deny.json()).toEqual({ denied: true });
    const deniedPoll = await pollDevice(env, deniedStart.device_code);
    expect(deniedPoll.status).toBe(400);
    expect(((await deniedPoll.json()) as { error: { code: string } }).error.code).toBe("access_denied");
    const deniedApprove = await call(app, env, "/v1/auth/device/approve", {
      method: "POST",
      headers: csrfHeaders(owner.cookie),
      body: { code: deniedStart.user_code },
    });
    expect(deniedApprove.status).toBe(409);

    const expiring = await startDevice(env, { machine_id: "machine-expire" });
    const expiringHash = await sha256Hex(expiring.device_code);
    ctx.db.db
      .prepare("UPDATE device_auth_requests SET expires_at = ? WHERE device_code_hash = ?")
      .run(new Date(Date.now() - 1000).toISOString(), expiringHash);
    const expiredPoll = await pollDevice(env, expiring.device_code);
    expect(expiredPoll.status).toBe(400);
    expect(((await expiredPoll.json()) as { error: { code: string } }).error.code).toBe("expired_token");
    expect(ctx.db.one<{ status: string }>("SELECT status FROM device_auth_requests WHERE device_code_hash = ?", expiringHash)?.status).toBe("expired");
    const expiredInfo = await call(app, env, `/v1/auth/device/info?code=${encodeURIComponent(expiring.user_code)}`, {
      headers: { cookie: owner.cookie },
    });
    expect(expiredInfo.status).toBe(410);

    const stale = await startDevice(env, { machine_id: "machine-stale" });
    const staleHash = await sha256Hex(stale.device_code);
    ctx.db.db
      .prepare("UPDATE device_auth_requests SET expires_at = ? WHERE device_code_hash = ?")
      .run(new Date(Date.now() - 5000).toISOString(), staleHash);
    await startDevice(env, { machine_id: "machine-fresh" });
    expect(
      ctx.db.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM device_auth_requests WHERE device_code_hash = ?",
        staleHash,
      )?.n,
    ).toBe(0);

    const unconfiguredEnv = { ...ctx.env, SESSION_SECRET: undefined, OPS_INGEST_SECRET: undefined } as Env;
    const unconfigured = await call(app, unconfiguredEnv, "/v1/auth/device/start", {
      method: "POST",
      body: { machine_id: "m-x" },
    });
    expect(unconfigured.status).toBe(503);
    expect(((await unconfigured.json()) as { error: { code: string } }).error.code).toBe(
      "device_auth_not_configured",
    );
  });

  it("requires a privileged interactive browser session with strict CSRF on approve, deny, and revoke", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await cookieSession(ctx.db, "@owner", "owner");
    const builder = await cookieSession(ctx.db, "@builder", "builder");
    const pending = await startDevice(env, { machine_id: "csrf-machine" });
    const payload = { code: pending.user_code };

    const bearerApprove = await call(app, env, "/v1/auth/device/approve", {
      method: "POST",
      token: owner.token,
      headers: { origin, "x-snxw-csrf": "1" },
      body: payload,
    });
    expect(bearerApprove.status).toBe(403);
    expect(((await bearerApprove.json()) as { error: { code: string } }).error.code).toBe(
      "interactive_session_required",
    );
    const bearerInfo = await call(
      app,
      env,
      `/v1/auth/device/info?code=${encodeURIComponent(pending.user_code)}`,
      { token: owner.token },
    );
    expect(bearerInfo.status).toBe(403);
    expect(((await bearerInfo.json()) as { error: { code: string } }).error.code).toBe(
      "interactive_session_required",
    );

    const builderApprove = await call(app, env, "/v1/auth/device/approve", {
      method: "POST",
      headers: csrfHeaders(builder.cookie),
      body: payload,
    });
    expect(builderApprove.status).toBe(403);

    const noOrigin = await call(app, env, "/v1/auth/device/approve", {
      method: "POST",
      headers: { cookie: owner.cookie, "x-snxw-csrf": "1" },
      body: payload,
    });
    expect(noOrigin.status).toBe(403);
    expect(((await noOrigin.json()) as { error: { code: string } }).error.code).toBe("csrf_origin_mismatch");

    const badOrigin = await call(app, env, "/v1/auth/device/approve", {
      method: "POST",
      headers: { cookie: owner.cookie, origin: "https://evil.example.com", "x-snxw-csrf": "1" },
      body: payload,
    });
    expect(badOrigin.status).toBe(403);
    expect(((await badOrigin.json()) as { error: { code: string } }).error.code).toBe(
      "csrf_origin_mismatch",
    );

    const noCsrf = await call(app, env, "/v1/auth/device/approve", {
      method: "POST",
      headers: { cookie: owner.cookie, origin },
      body: payload,
    });
    expect(noCsrf.status).toBe(403);
    expect(((await noCsrf.json()) as { error: { code: string } }).error.code).toBe("csrf_header_required");

    const wrongContentType = await app.request(
      "/v1/auth/device/approve",
      {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          origin,
          "x-snxw-csrf": "1",
          "content-type": "text/plain",
        },
        body: JSON.stringify(payload),
      },
      env,
    );
    expect(wrongContentType.status).toBe(415);
    expect(((await wrongContentType.json()) as { error: { code: string } }).error.code).toBe(
      "unsupported_media_type",
    );

    const missingDenyCsrf = await call(app, env, "/v1/auth/device/deny", {
      method: "POST",
      headers: { cookie: owner.cookie, origin },
      body: payload,
    });
    expect(missingDenyCsrf.status).toBe(403);
    expect(((await missingDenyCsrf.json()) as { error: { code: string } }).error.code).toBe(
      "csrf_header_required",
    );

    const approved = await call(app, env, "/v1/auth/device/approve", {
      method: "POST",
      headers: csrfHeaders(owner.cookie),
      body: payload,
    });
    expect(approved.status).toBe(200);
    const deviceId = ((await approved.json()) as { device: { id: string } }).device.id;

    const revokeNoCsrf = await call(app, env, `/v1/devices/${deviceId}`, {
      method: "DELETE",
      headers: { cookie: owner.cookie, origin },
    });
    expect(revokeNoCsrf.status).toBe(403);
    expect(((await revokeNoCsrf.json()) as { error: { code: string } }).error.code).toBe(
      "csrf_header_required",
    );
    const revokeBadOrigin = await call(app, env, `/v1/devices/${deviceId}/revoke`, {
      method: "POST",
      headers: { cookie: owner.cookie, origin: "https://evil.example.com", "x-snxw-csrf": "1" },
    });
    expect(revokeBadOrigin.status).toBe(403);
    expect(((await revokeBadOrigin.json()) as { error: { code: string } }).error.code).toBe(
      "csrf_origin_mismatch",
    );
    expect(
      ctx.db.one<{ revoked_at: string | null }>("SELECT revoked_at FROM devices WHERE id = ?", deviceId)
        ?.revoked_at,
    ).toBeNull();

    const revoked = await call(app, env, `/v1/devices/${deviceId}`, {
      method: "DELETE",
      headers: csrfHeaders(owner.cookie),
    });
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toMatchObject({ revoked: true, id: deviceId, streams_closed: 0 });
  });

  it("revokes one device immediately without affecting others, supports ops events, presence, and same-machine replacement", async () => {
    const ctx = createTestContext();
    const env = deviceEnv(ctx.env);
    const owner = await cookieSession(ctx.db, "@owner", "owner");

    const first = await createDevice(env, owner.cookie, "Laptop", "machine-a");
    const second = await createDevice(env, owner.cookie, "Desktop", "machine-b");

    expect((await call(app, env, "/v1/cards", { token: first.grant.cloud_token })).status).toBe(200);
    expect((await call(app, env, "/v1/cards", { token: second.grant.cloud_token })).status).toBe(200);

    const body = JSON.stringify({ events: [{ type: "deploy", payload: { ok: true } }] });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(first.grant.ops_secret),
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
      token: first.grant.cloud_token,
      headers: {
        "x-ops-timestamp": timestamp,
        "x-ops-signature": `sha256=${signature}`,
      },
      body: JSON.parse(body),
    });
    expect(ops.status).toBe(200);
    expect(((await ops.json()) as { accepted: number }).accepted).toBe(1);
    expect(ctx.db.one<{ workspace_id: string }>("SELECT workspace_id FROM ops_events")?.workspace_id).toBe(
      "workspace",
    );
    const badSig = await call(app, env, "/v1/ops/events", {
      method: "POST",
      token: first.grant.cloud_token,
      headers: {
        "x-ops-timestamp": timestamp,
        "x-ops-signature": `sha256=${"0".repeat(64)}`,
      },
      body: JSON.parse(body),
    });
    expect(badSig.status).toBe(401);

    const presence = await call(app, env, "/v1/presence", {
      method: "POST",
      token: first.grant.cloud_token,
      body: {
        machine_id: "machine-a",
        status: "running",
        connected_agents: ["claude", "codex"],
      },
    });
    expect(presence.status).toBe(200);
    const devicesAfterPresence = await call(app, env, "/v1/devices", {
      headers: { cookie: owner.cookie },
    });
    const list = ((await devicesAfterPresence.json()) as {
      devices: Array<{
        id: string;
        online: boolean;
        connected_agents: string[];
        last_seen_at: string | null;
      }>;
    }).devices;
    const firstListed = list.find((item) => item.id === first.grant.device_id)!;
    expect(firstListed.online).toBe(true);
    expect(firstListed.connected_agents).toEqual(["claude", "codex"]);
    expect(firstListed.last_seen_at).toBeTruthy();

    const throttledAt = new Date(Date.now() - 10_000).toISOString();
    ctx.db.db
      .prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
      .run(throttledAt, first.grant.device_id);
    await call(app, env, "/v1/presence", {
      method: "POST",
      token: first.grant.cloud_token,
      body: { machine_id: "machine-a", status: "running", connected_agents: ["claude", "codex"] },
    });
    expect(
      ctx.db.one<{ last_seen_at: string | null; connected_agents: string }>(
        "SELECT last_seen_at, connected_agents FROM devices WHERE id = ?",
        first.grant.device_id,
      ),
    ).toEqual({ last_seen_at: throttledAt, connected_agents: '["claude","codex"]' });
    await call(app, env, "/v1/presence", {
      method: "POST",
      token: first.grant.cloud_token,
      body: { machine_id: "machine-a", status: "running", connected_agents: ["opencode"] },
    });
    expect(
      ctx.db.one<{ last_seen_at: string | null; connected_agents: string }>(
        "SELECT last_seen_at, connected_agents FROM devices WHERE id = ?",
        first.grant.device_id,
      ),
    ).toEqual({ last_seen_at: throttledAt, connected_agents: '["opencode"]' });

    const revoked = await call(app, env, `/v1/devices/${first.grant.device_id}`, {
      method: "DELETE",
      headers: csrfHeaders(owner.cookie),
    });
    expect(revoked.status).toBe(200);
    expect((await call(app, env, "/v1/cards", { token: first.grant.cloud_token })).status).toBe(401);
    expect(
      (
        await call(app, env, "/v1/ops/events", {
          method: "POST",
          token: first.grant.cloud_token,
          headers: {
            "x-ops-timestamp": timestamp,
            "x-ops-signature": `sha256=${signature}`,
          },
          body: JSON.parse(body),
        })
      ).status,
    ).toBe(401);
    expect((await call(app, env, "/v1/cards", { token: second.grant.cloud_token })).status).toBe(200);
    const activeDevices = await call(app, env, "/v1/devices", { headers: { cookie: owner.cookie } });
    expect(
      ((await activeDevices.json()) as { devices: Array<{ id: string }> }).devices.map((d) => d.id),
    ).toEqual([second.grant.device_id]);
    const allDevices = await call(app, env, "/v1/devices?include_revoked=1", {
      headers: { cookie: owner.cookie },
    });
    const allList = ((await allDevices.json()) as { devices: Array<{ id: string; revoked_at: string | null }> }).devices;
    expect(allList).toHaveLength(2);
    expect(allList.find((d) => d.id === first.grant.device_id)?.revoked_at).toBeTruthy();

    const replacement = await createDevice(env, owner.cookie, "Desktop v2", "machine-b");
    expect(
      ctx.db.one<{ revoked_at: string | null }>(
        "SELECT revoked_at FROM devices WHERE id = ?",
        second.grant.device_id,
      )?.revoked_at,
    ).toBeTruthy();
    expect((await call(app, env, "/v1/cards", { token: second.grant.cloud_token })).status).toBe(401);
    expect((await call(app, env, "/v1/cards", { token: replacement.grant.cloud_token })).status).toBe(200);
  });
});
