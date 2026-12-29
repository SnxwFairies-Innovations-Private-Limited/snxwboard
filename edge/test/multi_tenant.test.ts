import { afterEach, describe, expect, it } from "vitest";
import { app } from "../src/index";
import type { Env } from "../src/types";
import { call, closeSse, createTestContext, readSse } from "./harness";

const origin = "https://board.example.com";
const sessionSecret = "test-session-secret-multi-tenant";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function base64Url(value: string): string {
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function googleIdToken(email: string, aud: string): string {
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64Url(
    JSON.stringify({
      iss: "https://accounts.google.com",
      aud,
      email,
      email_verified: true,
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
  );
  return `${header}.${payload}.signature`;
}

function cookiePair(setCookie: string | null, name: string): string | null {
  if (!setCookie) return null;
  for (const part of setCookie.split(/,(?=[^;,]+=)/)) {
    const pair = part.split(";")[0]?.trim() ?? "";
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return null;
}

function hostedEnv(env: Env): Env {
  return {
    ...env,
    HOSTED_MULTI_TENANT: "true",
    SESSION_SECRET: sessionSecret,
    GOOGLE_CLIENT_ID: "google-client-id",
    GOOGLE_CLIENT_SECRET: "google-client-secret",
    WEB_APP_URL: origin,
  };
}

async function signInWithGoogle(env: Env, email: string): Promise<string> {
  const start = await call(app, env, "/v1/auth/google/start?next=/");
  expect(start.status).toBe(302);
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
  const stateCookie = cookiePair(start.headers.get("set-cookie"), "snxw_oauth_state")!;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://oauth2.googleapis.com/token") {
      return Response.json({
        access_token: "google-token",
        id_token: googleIdToken(email, "google-client-id"),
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
  expect(callback.headers.get("location")).toBe(`${origin}/`);
  const session = cookiePair(callback.headers.get("set-cookie"), "snxw_session");
  expect(session).toBeTruthy();
  return session!;
}

function csrfHeaders(cookie: string): Record<string, string> {
  return { cookie, origin, "x-snxw-csrf": "1" };
}

async function mcpCall(
  env: Env,
  cookie: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ status: number; structured?: Record<string, unknown> }> {
  const res = await call(app, env, "/mcp", {
    method: "POST",
    headers: csrfHeaders(cookie),
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
  });
  const body = (await res.json()) as { result?: { structuredContent?: Record<string, unknown> } };
  return { status: res.status, structured: body.result?.structuredContent };
}

describe("hosted multi-tenant workspace isolation", () => {
  it("auto-provisions distinct isolated workspaces for two OAuth users", async () => {
    const { env: baseEnv, db } = createTestContext();
    const env = hostedEnv(baseEnv);
    const aliceCookie = await signInWithGoogle(env, "alice@example.com");
    const bobCookie = await signInWithGoogle(env, "bob@example.com");

    const identities = db.query<{ handle: string; email: string; role: string; workspace_id: string; board_view: string }>(
      "SELECT handle, email, role, workspace_id, board_view FROM identities ORDER BY handle",
    );
    expect(identities).toHaveLength(2);
    expect(identities[0]).toMatchObject({
      handle: "@alice",
      email: "alice@example.com",
      role: "owner",
      board_view: "full",
    });
    expect(identities[1]).toMatchObject({
      handle: "@bob",
      email: "bob@example.com",
      role: "owner",
      board_view: "full",
    });
    expect(identities[0]!.workspace_id).not.toBe(identities[1]!.workspace_id);
    expect(identities[0]!.workspace_id).toMatch(/^ws_/);
    expect(identities[1]!.workspace_id).toMatch(/^ws_/);
    expect(identities[0]!.workspace_id).not.toBe("workspace");
    const workspaces = db.query<{ id: string; sandbox_enabled: number; owner_identity_id: string }>(
      "SELECT id, sandbox_enabled, owner_identity_id FROM workspaces WHERE id LIKE 'ws_%'",
    );
    expect(workspaces).toHaveLength(2);
    expect(workspaces.every((row) => row.sandbox_enabled === 0)).toBe(true);

    const meA = await call(app, env, "/v1/auth/me", { headers: csrfHeaders(aliceCookie) });
    const meB = await call(app, env, "/v1/auth/me", { headers: csrfHeaders(bobCookie) });
    const bodyA = (await meA.json()) as { handle: string; workspace_id: string; hosted_multi_tenant: boolean };
    const bodyB = (await meB.json()) as { handle: string; workspace_id: string; hosted_multi_tenant: boolean };
    expect(bodyA).toMatchObject({ handle: "@alice", hosted_multi_tenant: true });
    expect(bodyB).toMatchObject({ handle: "@bob", hosted_multi_tenant: true });
    expect(bodyA.workspace_id).not.toBe(bodyB.workspace_id);

    const cardA = await call(app, env, "/v1/cards", {
      method: "POST",
      headers: csrfHeaders(aliceCookie),
      body: { title: "Alice secret card", status: "running" },
    });
    expect(cardA.status).toBe(200);
    const cardAId = ((await cardA.json()) as { card: { id: string } }).card.id;

    const projectA = await call(app, env, "/v1/projects", {
      method: "POST",
      headers: csrfHeaders(aliceCookie),
      body: { name: "Shared", description: "alice project" },
    });
    expect(projectA.status).toBe(200);
    const projectAId = ((await projectA.json()) as { project: { id: string; slug: string } }).project.id;
    const projectB = await call(app, env, "/v1/projects", {
      method: "POST",
      headers: csrfHeaders(bobCookie),
      body: { name: "Shared", description: "bob project" },
    });
    expect(projectB.status).toBe(200);
    const projectBId = ((await projectB.json()) as { project: { id: string; slug: string } }).project.id;
    expect(projectAId).not.toBe(projectBId);

    const docA = await call(app, env, "/v1/documents", {
      method: "POST",
      headers: csrfHeaders(aliceCookie),
      body: { slug: "notes", title: "Alice notes", body: "top-secret-alice" },
    });
    expect(docA.status).toBe(200);
    const docAId = ((await docA.json()) as { document: { id: string } }).document.id;
    const bobDocs = await call(app, env, "/v1/documents", { headers: csrfHeaders(bobCookie) });
    expect(await bobDocs.json()).toEqual({ documents: [] });
    expect((await call(app, env, "/v1/documents/notes", { headers: csrfHeaders(bobCookie) })).status).toBe(404);
    const docB = await call(app, env, "/v1/documents", {
      method: "POST",
      headers: csrfHeaders(bobCookie),
      body: { slug: "notes", title: "Bob notes", body: "top-secret-bob" },
    });
    expect(docB.status).toBe(200);
    const docBId = ((await docB.json()) as { document: { id: string } }).document.id;
    expect(docBId).not.toBe(docAId);
    expect(((await (await call(app, env, "/v1/documents/notes", { headers: csrfHeaders(aliceCookie) })).json()) as { document: { id: string; body: string } }).document).toMatchObject({
      id: docAId,
      body: "top-secret-alice",
    });

    const standardA = await call(app, env, "/v1/standards", {
      method: "POST",
      headers: csrfHeaders(aliceCookie),
      body: { title: "Alice standard", body: "alice-only-rule" },
    });
    expect(standardA.status).toBe(200);
    const bobStandards = await call(app, env, "/v1/standards", { headers: csrfHeaders(bobCookie) });
    expect(((await bobStandards.json()) as { standards: unknown[] }).standards).toEqual([]);
    const aliceStandards = await call(app, env, "/v1/standards", { headers: csrfHeaders(aliceCookie) });
    expect(((await aliceStandards.json()) as { standards: unknown[] }).standards).toHaveLength(1);

    const digestA = await call(app, env, "/v1/ops/digests", {
      method: "POST",
      headers: csrfHeaders(aliceCookie),
      body: { id: "dig_shared", date: "2026-12-29", title: "Alice digest", summary: "private summary" },
    });
    expect(digestA.status).toBe(200);
    const bobDigests = await call(app, env, "/v1/ops/digests", { headers: csrfHeaders(bobCookie) });
    expect(((await bobDigests.json()) as { digests: unknown[] }).digests).toEqual([]);
    const bobDigestSameId = await call(app, env, "/v1/ops/digests", {
      method: "POST",
      headers: csrfHeaders(bobCookie),
      body: { id: "dig_shared", date: "2026-12-29", title: "Bob digest", summary: "bob summary" },
    });
    expect(bobDigestSameId.status).toBe(200);
    const digestRows = db.query<{ title: string; workspace_id: string }>(
      "SELECT title, workspace_id FROM ops_digests WHERE id = ? ORDER BY title",
      "dig_shared",
    );
    expect(digestRows.map((row) => row.title)).toEqual(["Alice digest", "Bob digest"]);
    expect(new Set(digestRows.map((row) => row.workspace_id)).size).toBe(2);
    const bobDigestsAfter = await call(app, env, "/v1/ops/digests", { headers: csrfHeaders(bobCookie) });
    expect(((await bobDigestsAfter.json()) as { digests: Array<{ title: string }> }).digests.map((d) => d.title)).toEqual([
      "Bob digest",
    ]);

    const bobCards = await call(app, env, "/v1/cards", { headers: csrfHeaders(bobCookie) });
    expect(((await bobCards.json()) as { cards: unknown[] }).cards).toEqual([]);
    expect(
      (
        await call(app, env, `/v1/cards/${cardAId}`, {
          method: "PATCH",
          headers: csrfHeaders(bobCookie),
          body: { title: "Hijacked" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(app, env, `/v1/cards/${cardAId}/decision`, {
          method: "POST",
          headers: csrfHeaders(bobCookie),
          body: { action: "approve" },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(app, env, `/v1/documents/${docAId}`, {
          method: "PATCH",
          headers: csrfHeaders(bobCookie),
          body: { title: "Hijacked" },
        })
      ).status,
    ).toBe(404);
    expect(
      (await call(app, env, `/v1/documents/${docAId}`, { method: "DELETE", headers: csrfHeaders(bobCookie) })).status,
    ).toBe(404);
    expect(
      (
        await call(app, env, `/v1/projects/${projectAId}`, {
          method: "PATCH",
          headers: csrfHeaders(bobCookie),
          body: { name: "Hijacked" },
        })
      ).status,
    ).toBe(404);

    const provisionDevice = async (
      cookie: string,
      deviceName: string,
      machineId: string,
    ): Promise<{ id: string; grant: { cloud_token: string; ops_secret: string; handle: string } }> => {
      const startRes = await call(app, env, "/v1/auth/device/start", {
        method: "POST",
        body: { device_name: deviceName, machine_id: machineId },
      });
      expect(startRes.status).toBe(200);
      const start = (await startRes.json()) as { device_code: string; user_code: string };
      const approveRes = await call(app, env, "/v1/auth/device/approve", {
        method: "POST",
        headers: csrfHeaders(cookie),
        body: { code: start.user_code },
      });
      expect(approveRes.status).toBe(200);
      const approved = (await approveRes.json()) as { device: { id: string } };
      const pollRes = await call(app, env, "/v1/auth/device/poll", {
        method: "POST",
        body: { device_code: start.device_code },
      });
      expect(pollRes.status).toBe(200);
      const grant = (await pollRes.json()) as { cloud_token: string; ops_secret: string; handle: string };
      return { id: approved.device.id, grant };
    };
    const aliceDevice = await provisionDevice(aliceCookie, "Alice Laptop", "alice-machine");
    const bobDevice = await provisionDevice(bobCookie, "Bob Laptop", "bob-machine");
    const aliceDeviceId = aliceDevice.id;
    const aliceDevices = await call(app, env, "/v1/devices", { headers: csrfHeaders(aliceCookie) });
    expect(((await aliceDevices.json()) as { devices: Array<{ id: string }> }).devices.map((d) => d.id)).toEqual([
      aliceDevice.id,
    ]);
    const bobDevices = await call(app, env, "/v1/devices", { headers: csrfHeaders(bobCookie) });
    expect(((await bobDevices.json()) as { devices: Array<{ id: string }> }).devices.map((d) => d.id)).toEqual([
      bobDevice.id,
    ]);
    const bobRevoke = await call(app, env, `/v1/devices/${aliceDeviceId}`, {
      method: "DELETE",
      headers: csrfHeaders(bobCookie),
    });
    expect(bobRevoke.status).toBe(404);

    const opsBody = JSON.stringify({
      events: [{ id: "evt-1", type: "deploy", source: "tenant-test", payload: { same: true } }],
    });
    const postSignedOps = async (opsSecret: string, cloudToken: string) => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(opsSecret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sigBuf = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(`${timestamp}.${opsBody}`),
      );
      const signature = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
      return call(app, env, "/v1/ops/events", {
        method: "POST",
        token: cloudToken,
        headers: { "x-ops-timestamp": timestamp, "x-ops-signature": `sha256=${signature}` },
        body: JSON.parse(opsBody),
      });
    };
    expect((await postSignedOps(aliceDevice.grant.ops_secret, aliceDevice.grant.cloud_token)).status).toBe(200);
    expect((await postSignedOps(bobDevice.grant.ops_secret, bobDevice.grant.cloud_token)).status).toBe(200);
    expect(
      db.query<{ workspace_id: string }>("SELECT workspace_id FROM ops_events WHERE id = 'evt-1' ORDER BY workspace_id"),
    ).toHaveLength(2);
    expect(new Set(db.query<{ workspace_id: string }>("SELECT workspace_id FROM ops_events WHERE id = 'evt-1'").map((r) => r.workspace_id)).size).toBe(2);
    const aliceOps = await call(app, env, "/v1/ops/events", { headers: { cookie: aliceCookie } });
    const bobOps = await call(app, env, "/v1/ops/events", { headers: { cookie: bobCookie } });
    expect(((await aliceOps.json()) as { events: Array<{ id: string }> }).events.map((e) => e.id)).toEqual(["evt-1"]);
    expect(((await bobOps.json()) as { events: Array<{ id: string }> }).events.map((e) => e.id)).toEqual(["evt-1"]);

    for (const cookie of [aliceCookie, bobCookie]) {
      const personRes = await call(app, env, "/v1/people", {
        method: "POST",
        headers: csrfHeaders(cookie),
        body: { name: "Priya" },
      });
      expect(personRes.status).toBe(200);
      const teamRes = await call(app, env, "/v1/team", {
        method: "POST",
        headers: csrfHeaders(cookie),
        body: { person: "Priya", view: "mine" },
      });
      expect(teamRes.status).toBe(200);
    }
    const priyas = db.query<{ workspace_id: string; handle: string }>(
      "SELECT workspace_id, handle FROM identities WHERE person = 'Priya' ORDER BY workspace_id",
    );
    expect(priyas).toHaveLength(2);
    expect(new Set(priyas.map((row) => row.workspace_id)).size).toBe(2);

    const alicePresence = await call(app, env, "/v1/presence", {
      method: "POST",
      headers: csrfHeaders(aliceCookie),
      body: { machine_id: "alice-machine", status: "running" },
    });
    expect(alicePresence.status).toBe(200);
    const bobPresence = await call(app, env, "/v1/presence", { headers: csrfHeaders(bobCookie) });
    expect(((await bobPresence.json()) as { presence: unknown[] }).presence).toEqual([]);
    const alicePresenceList = await call(app, env, "/v1/presence", { headers: csrfHeaders(aliceCookie) });
    expect(((await alicePresenceList.json()) as { presence: Array<{ handle: string }> }).presence[0]?.handle).toBe(
      "@alice",
    );

    const aliceRunning = await mcpCall(env, aliceCookie, "whats_running");
    expect((aliceRunning.structured?.cards as unknown[]).length).toBe(1);
    const bobRunning = await mcpCall(env, bobCookie, "whats_running");
    expect(bobRunning.structured?.cards).toEqual([]);
    const bobMcpDocs = await mcpCall(env, bobCookie, "list_documents");
    expect((bobMcpDocs.structured?.documents as Array<{ id: string }>).map((d) => d.id)).toEqual([docBId]);
    const bobSearch = await mcpCall(env, bobCookie, "search_workspace", { query: "top-secret-alice" });
    const bobResults = bobSearch.structured?.results as {
      cards: unknown[];
      notes: unknown[];
      projects: unknown[];
      standards: unknown[];
    };
    expect(bobResults.cards).toEqual([]);
    expect(bobResults.notes).toEqual([]);
    expect(bobResults.projects).toEqual([]);
    expect(bobResults.standards).toEqual([]);
    const bobProjects = await mcpCall(env, bobCookie, "list_projects");
    expect((bobProjects.structured?.projects as Array<{ id: string }>).map((p) => p.id)).toEqual([projectBId]);

    const stream = await call(app, env, "/v1/inbox/stream?handle=@alice", {
      headers: csrfHeaders(aliceCookie),
    });
    expect(stream.status).toBe(200);
    const crossMessage = await call(app, env, "/v1/messages", {
      method: "POST",
      headers: csrfHeaders(bobCookie),
      body: { from_handle: "@bob", to_handle: "@alice", body: "cross-tenant-should-not-leak" },
    });
    expect(crossMessage.status).toBe(200);
    const sameMessage = await call(app, env, "/v1/messages", {
      method: "POST",
      headers: csrfHeaders(aliceCookie),
      body: { from_handle: "@alice", to_handle: "@alice", body: "same-tenant-visible" },
    });
    expect(sameMessage.status).toBe(200);
    const read = await readSse(stream, (text) => text.includes("same-tenant-visible"));
    await closeSse(read.reader);
    expect(read.text).toContain("same-tenant-visible");
    expect(read.text).not.toContain("cross-tenant-should-not-leak");
  });
});
