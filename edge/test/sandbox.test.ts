import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { signSandboxBody } from "../src/sandbox";
import { call, createTestContext, restoreFetch, seedIdentity, stubFetch } from "./harness";

const CALLBACK_URL = "https://api.example.com/v1/sandbox/callback";
const SANDBOX_SECRET = "test-sandbox-dispatch-secret-0123456789";

afterEach(() => {
  restoreFetch();
});

describe("sandbox dispatch and callbacks", () => {
  it("enforces RBAC, configuration, dependency blockers, and WIP cap", async () => {
    const { env, db } = createTestContext();
    env.SANDBOX_ENABLED = "true";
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
    env.SANDBOX_CALLBACK_URL = CALLBACK_URL;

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
    env.SANDBOX_ENABLED = "true";
    env.SANDBOX_DISPATCH_URL = "https://sandbox.example.com";
    env.SANDBOX_DISPATCH_SECRET = SANDBOX_SECRET;
    env.SANDBOX_CALLBACK_URL = CALLBACK_URL;
    const owner = await seedIdentity(db, "@owner", "owner");

    const captured: Array<{ url: string; headers: Headers; body: string }> = [];
    stubFetch(vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ""),
      });
      return new Response(JSON.stringify({ ok: true, sandbox_id: "sbx_test_1" }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    }));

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
    env.SANDBOX_ENABLED = "true";
    env.SANDBOX_DISPATCH_URL = "https://sandbox.example.com";
    env.SANDBOX_DISPATCH_SECRET = SANDBOX_SECRET;
    env.SANDBOX_CALLBACK_URL = CALLBACK_URL;
    const owner = await seedIdentity(db, "@owner", "owner");

    stubFetch(vi.fn(async () => new Response(JSON.stringify({ ok: true, sandbox_id: "sbx_mcp" }), { status: 202 })));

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

  it("rejects unsafe repos and branches and never takes a callback address from the caller", async () => {
    const { env, db } = createTestContext();
    env.SANDBOX_ENABLED = "true";
    env.SANDBOX_DISPATCH_URL = "https://sandbox.example.com";
    env.SANDBOX_DISPATCH_SECRET = SANDBOX_SECRET;
    env.SANDBOX_CALLBACK_URL = CALLBACK_URL;
    const owner = await seedIdentity(db, "@owner", "owner");
    const bodies: string[] = [];
    stubFetch(vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return new Response("{}", { status: 202 });
    }));
    const cardRes = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Validate input", status: "ready" },
    });
    const { card } = (await cardRes.json()) as { card: { id: string } };
    const dispatch = (body: Record<string, unknown>) =>
      call(app, env, `/v1/cards/${card.id}/dispatch`, { method: "POST", token: owner.token, body });

    for (const repo of [
      "--upload-pack=x/y",
      "http://example.com/a.git",
      "https://169.254.169.254/a",
      "https://git.example.com/octo/app",
      "https://github.com.example.com/octo/app",
      "octo/..",
      "https://user:pass@example.com/a.git",
      "just-a-name",
      42,
    ]) {
      expect((await dispatch({ repo })).status).toBe(400);
    }
    for (const branch of ["--upload-pack=x", "-b", "a..b", "a b", 42]) {
      expect((await dispatch({ repo: "octo/app", branch })).status).toBe(400);
    }
    expect(bodies).toHaveLength(0);

    const ok = await dispatch({
      repo: "octo/app",
      branch: "feat/x-1",
      callback_url: "http://169.254.169.254/",
      callback_origin: "http://169.254.169.254",
    });
    expect(ok.status).toBe(201);
    expect((JSON.parse(bodies[0]!) as { callback_url: string }).callback_url).toBe(CALLBACK_URL);
  });

  it("keeps the first terminal status when a callback lands during a stop", async () => {
    const { env, db } = createTestContext();
    env.SANDBOX_ENABLED = "true";
    env.SANDBOX_DISPATCH_URL = "https://sandbox.example.com";
    env.SANDBOX_DISPATCH_SECRET = SANDBOX_SECRET;
    env.SANDBOX_CALLBACK_URL = CALLBACK_URL;
    const owner = await seedIdentity(db, "@owner", "owner");
    let runId = "";
    stubFetch(vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/stop")) {
        const body = JSON.stringify({ run_id: runId, status: "completed", exit_code: 0 });
        const ts = String(Math.floor(Date.now() / 1000));
        const sig = await signSandboxBody(SANDBOX_SECRET, ts, body);
        const landed = await app.request(
          "/v1/sandbox/callback",
          { method: "POST", headers: { "x-sandbox-timestamp": ts, "x-sandbox-signature": `sha256=${sig}` }, body },
          env,
        );
        expect(landed.status).toBe(200);
      }
      return new Response("{}", { status: 202 });
    }));
    const cardRes = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Race", status: "ready" },
    });
    const { card } = (await cardRes.json()) as { card: { id: string } };
    const dispatched = await call(app, env, `/v1/cards/${card.id}/dispatch`, {
      method: "POST",
      token: owner.token,
      body: {},
    });
    runId = ((await dispatched.json()) as { run: { id: string } }).run.id;

    const stopped = await call(app, env, `/v1/runs/${runId}/stop`, { method: "POST", token: owner.token });
    const result = (await stopped.json()) as { run: { status: string }; card: unknown };
    expect(result.run.status).toBe("completed");
    expect(result.card).toBeNull();
    const count = (sql: string) => (db.db.prepare(sql).get() as { n: number }).n;
    expect(count("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'sandbox.stop'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM cards WHERE status = 'review'")).toBe(1);
  });

  it("stops the container when the card changed while it was being dispatched", async () => {
    const { env, db } = createTestContext();
    env.SANDBOX_ENABLED = "true";
    env.SANDBOX_DISPATCH_URL = "https://sandbox.example.com";
    env.SANDBOX_DISPATCH_SECRET = SANDBOX_SECRET;
    env.SANDBOX_CALLBACK_URL = CALLBACK_URL;
    const owner = await seedIdentity(db, "@owner", "owner");
    const cardRes = await call(app, env, "/v1/cards", {
      method: "POST",
      token: owner.token,
      body: { title: "Conflict", status: "ready" },
    });
    const { card } = (await cardRes.json()) as { card: { id: string } };
    const urls: string[] = [];
    stubFetch(vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (String(input).endsWith("/dispatch")) {
        db.db.prepare("UPDATE cards SET version = version + 1 WHERE id = ?").run(card.id);
      }
      return new Response("{}", { status: 202 });
    }));
    const res = await call(app, env, `/v1/cards/${card.id}/dispatch`, {
      method: "POST",
      token: owner.token,
      body: { repo: "https://github.com/octo/app.git" },
    });
    expect(res.status).toBe(409);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toMatch(/\/runs\/run_[^/]+\/stop$/);
  });
});
