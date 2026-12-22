import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { signSandboxBody } from "../src/sandbox";
import { call, createTestContext, seedIdentity } from "./harness";

const SANDBOX_SECRET = "test-sandbox-dispatch-secret-0123456789";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sandbox dispatch and callbacks", () => {
  it("enforces RBAC, configuration, dependency blockers, and WIP cap", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");

    const cardRes = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Run container build", status: "ready" },
    });
    const card = ((await cardRes.json()) as { card: { id: string } }).card;

    const builderDenied = await call(app, env, `/v1/cards/${card.id}/dispatch`, {
      method: "POST",
      token: builder.token,
      body: { tier: "heavy" },
    });
    expect(builderDenied.status).toBe(403);

    const unconfigured = await call(app, env, `/v1/cards/${card.id}/dispatch`, {
      method: "POST",
      token: owner.token,
      body: { tier: "heavy" },
    });
    expect(unconfigured.status).toBe(501);

    env.SANDBOX_DISPATCH_URL = "https://sandbox.example.com";
    env.SANDBOX_DISPATCH_SECRET = SANDBOX_SECRET;

    const blockerRes = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Blocker", status: "ready" },
    });
    const blocker = ((await blockerRes.json()) as { card: { id: string } }).card;
    await call(app, env, `/v1/cards/${card.id}/dependencies`, {
      method: "POST",
      token: owner.token,
      body: { blocker_id: blocker.id },
    });

    const blocked = await call(app, env, `/v1/cards/${card.id}/dispatch`, {
      method: "POST",
      token: owner.token,
      body: { tier: "standard" },
    });
    expect(blocked.status).toBe(409);

    await call(app, env, `/v1/cards/${card.id}/dependencies/${blocker.id}`, {
      method: "DELETE",
      token: owner.token,
    });

    env.MAX_NEEDS_YOU = "1";
    await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Review item", status: "review" },
    });
    const wipBlocked = await call(app, env, `/v1/cards/${card.id}/dispatch`, {
      method: "POST",
      token: owner.token,
      body: { tier: "lite" },
    });
    expect(wipBlocked.status).toBe(429);
  });

  it("dispatches heavy 8 vCPU / 24 GiB / 40 GB sandbox, verifies callback HMAC, and handles stop", async () => {
    const { env, db } = createTestContext();
    env.SANDBOX_DISPATCH_URL = "https://sandbox.example.com";
    env.SANDBOX_DISPATCH_SECRET = SANDBOX_SECRET;
    const owner = await seedIdentity(db, "@owner", "owner");

    const captured: Array<{ url: string; headers: Headers; body: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        captured.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: String(init?.body ?? ""),
        });
        return new Response(JSON.stringify({ ok: true, sandbox_id: "sbx_test_1" }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const cardRes = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Heavy monorepo task", description: "Run full suite", status: "ready" },
    });
    const card = ((await cardRes.json()) as { card: { id: string } }).card;

    const dispatchRes = await call(app, env, `/v1/cards/${card.id}/dispatch`, {
      method: "POST",
      token: owner.token,
      body: {
        tier: "heavy",
        agent: "opencode",
        repo: "SnxwFairies-Innovations-Private-Limited/snxwboard",
        branch: "main",
        max_duration_sec: 9999,
      },
    });
    expect(dispatchRes.status).toBe(201);
    const dispatched = (await dispatchRes.json()) as {
      run: { id: string; tier: string; vcpu: number; memory_mib: number; disk_mb: number; max_duration_sec: number };
      card: { status: string; lease_agent: string };
    };
    expect(dispatched.run.tier).toBe("heavy");
    expect(dispatched.run.vcpu).toBe(8);
    expect(dispatched.run.memory_mib).toBe(24576);
    expect(dispatched.run.disk_mb).toBe(40000);
    expect(dispatched.run.max_duration_sec).toBe(1800);
    expect(dispatched.card.status).toBe("running");
    expect(dispatched.card.lease_agent).toBe("@sandbox-opencode");

    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe("https://sandbox.example.com/dispatch");
    expect(captured[0]!.headers.get("x-sandbox-signature")).toMatch(/^sha256=[0-9a-f]{64}$/);
    const sentPayload = JSON.parse(captured[0]!.body) as { instance: { vcpu: number; memoryMib: number; diskMb: number } };
    expect(sentPayload.instance).toEqual({ vcpu: 8, memoryMib: 24576, diskMb: 40000 });

    const listRes = await call(app, env, `/v1/runs?card_id=${card.id}`, { token: owner.token });
    expect(listRes.status).toBe(200);
    expect(((await listRes.json()) as { runs: unknown[] }).runs).toHaveLength(1);

    const badCallback = await call(app, env, "/v1/sandbox/callback", {
      method: "POST",
      headers: {
        "x-sandbox-timestamp": String(Math.floor(Date.now() / 1000)),
        "x-sandbox-signature": "sha256=" + "0".repeat(64),
      },
      body: { run_id: dispatched.run.id, status: "completed" },
    });
    expect(badCallback.status).toBe(401);

    const cbBody = JSON.stringify({
      run_id: dispatched.run.id,
      status: "completed",
      summary: "All checks green",
      diff_excerpt: "diff --git a/a.ts b/a.ts",
      exit_code: 0,
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signSandboxBody(SANDBOX_SECRET, ts, cbBody);
    const cbRes = await app.request(
      "/v1/sandbox/callback",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-sandbox-timestamp": ts,
          "x-sandbox-signature": `sha256=${sig}`,
        },
        body: cbBody,
      },
      env,
    );
    expect(cbRes.status).toBe(200);
    const cbJson = (await cbRes.json()) as { run: { status: string }; card: { status: string } };
    expect(cbJson.run.status).toBe("completed");
    expect(cbJson.card.status).toBe("review");

    const stopRes = await call(app, env, `/v1/runs/${dispatched.run.id}/stop`, {
      method: "POST",
      token: owner.token,
    });
    expect(stopRes.status).toBe(200);
    expect(((await stopRes.json()) as { run: { status: string } }).run.status).toBe("completed");

    const replayRes = await app.request(
      "/v1/sandbox/callback",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-sandbox-timestamp": ts,
          "x-sandbox-signature": `sha256=${sig}`,
        },
        body: cbBody,
      },
      env,
    );
    expect(replayRes.status).toBe(200);
    expect(((await replayRes.json()) as { duplicate?: boolean }).duplicate).toBe(true);
    const opsCount = db.db
      .prepare("SELECT COUNT(*) AS n FROM ops_events WHERE source = 'sandbox'")
      .get() as { n: number };
    expect(opsCount.n).toBe(1);
  });

  it("exposes dispatch_card, list_runs, and stop_run over MCP", async () => {
    const { env, db } = createTestContext();
    env.SANDBOX_DISPATCH_URL = "https://sandbox.example.com";
    env.SANDBOX_DISPATCH_SECRET = SANDBOX_SECRET;
    const owner = await seedIdentity(db, "@owner", "owner");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ ok: true, sandbox_id: "sbx_mcp" }), { status: 202 })),
    );

    const cardRes = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "MCP dispatch", status: "ready" },
    });
    const card = ((await cardRes.json()) as { card: { id: string } }).card;

    const disp = await call(app, env, "/mcp", {
      method: "POST",
      token: owner.token,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "dispatch_card", arguments: { card_id: card.id, tier: "lite" } },
      },
    });
    expect(disp.status).toBe(200);
    const runId = (
      (await disp.json()) as { result: { structuredContent: { run: { id: string } } } }
    ).result.structuredContent.run.id;

    const listed = await call(app, env, "/mcp", {
      method: "POST",
      token: owner.token,
      body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_runs", arguments: {} } },
    });
    expect(listed.status).toBe(200);

    const stopped = await call(app, env, "/mcp", {
      method: "POST",
      token: owner.token,
      body: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "stop_run", arguments: { run_id: runId } },
      },
    });
    expect(stopped.status).toBe(200);
  });
});
