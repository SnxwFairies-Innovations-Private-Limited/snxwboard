import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { createTestContext, seedIdentity, TEST_OPS_SECRET } from "./harness";
import type { Env } from "../src/types";

const encoder = new TextEncoder();

function bytesOf(text: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(text) as Uint8Array<ArrayBuffer>;
}

async function sign(timestamp: string, body: Uint8Array<ArrayBuffer>, secret = TEST_OPS_SECRET): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = new Uint8Array(new ArrayBuffer(timestamp.length + 1 + body.byteLength));
  signed.set(encoder.encode(`${timestamp}.`), 0);
  signed.set(body, timestamp.length + 1);
  const digest = await crypto.subtle.sign("HMAC", key, signed);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function signRaw(body: Uint8Array<ArrayBuffer>, secret = TEST_OPS_SECRET): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, body);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function gzip(body: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([body]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer()) as Uint8Array<ArrayBuffer>;
}

async function postOps(
  env: Env,
  body: Uint8Array<ArrayBuffer>,
  options: {
    timestamp?: string;
    signature?: string;
    encoding?: string;
    mode?: "prefixed" | "raw";
    ip?: string;
    authorization?: string;
  } = {},
): Promise<Response> {
  const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
  const signature =
    options.signature ??
    (options.mode === "raw" ? await signRaw(body) : await sign(timestamp, body));
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-ops-timestamp": timestamp,
    "x-ops-signature": `sha256=${signature}`,
  };
  if (options.encoding) headers["content-encoding"] = options.encoding;
  if (options.ip) headers["cf-connecting-ip"] = options.ip;
  if (options.authorization) headers.authorization = options.authorization;
  return app.request(
    "/v1/ops/events",
    { method: "POST", headers, body },
    env,
  );
}

describe("ops ingest", () => {
  it("accepts a correctly signed batch and writes it to D1", async () => {
    const { env, db } = createTestContext();
    const body = bytesOf(
      JSON.stringify({ events: [{ id: "evt_1", type: "deploy", source: "ci", payload: { ok: true } }] }),
    );
    const response = await postOps(env, body);
    expect(response.status).toBe(200);
    const result = (await response.json()) as { accepted: number; duplicates: number };
    expect(result.accepted).toBe(1);
    expect(result.duplicates).toBe(0);

    const row = db.one<{ id: string; type: string; source: string; payload: string }>(
      "SELECT id, type, source, payload FROM ops_events WHERE id = ?",
      "evt_1",
    );
    expect(row).toMatchObject({ id: "evt_1", type: "deploy", source: "ci" });
    expect(JSON.parse(row!.payload)).toEqual({ ok: true });
  });

  it("rejects a raw-body signature and requires the timestamp-prefixed HMAC", async () => {
    const { env } = createTestContext();
    const body = encoder.encode(JSON.stringify({ id: "evt_raw", type: "raw-signed" }));
    const response = await postOps(env, body, { mode: "raw" });
    expect(response.status).toBe(401);
  });

  it("is idempotent without an explicit id when the same body is re-sent", async () => {
    const { env, db } = createTestContext();
    const body = encoder.encode(JSON.stringify({ type: "deploy", payload: { revision: 7 } }));
    expect((await postOps(env, body)).status).toBe(200);
    const second = await postOps(env, body);
    expect(second.status).toBe(200);
    const result = (await second.json()) as { accepted: number; duplicates: number };
    expect(result.accepted).toBe(0);
    expect(result.duplicates).toBe(1);
    expect(db.query("SELECT seq FROM ops_events WHERE type = 'deploy'")).toHaveLength(1);
  });

  it("rejects an invalid signature", async () => {
    const { env } = createTestContext();
    const body = bytesOf(JSON.stringify({ type: "deploy" }));
    const response = await postOps(env, body, { signature: "0".repeat(64) });
    expect(response.status).toBe(401);
  });

  it("rejects a replayed timestamp outside the 300 second window", async () => {
    const { env } = createTestContext();
    const body = bytesOf(JSON.stringify({ type: "deploy" }));
    const stale = String(Math.floor(Date.now() / 1000) - 301);
    const response = await postOps(env, body, { timestamp: stale, signature: await sign(stale, body) });
    expect(response.status).toBe(401);
  });

  it("rejects missing signature headers", async () => {
    const { env } = createTestContext();
    const response = await app.request(
      "/v1/ops/events",
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      env,
    );
    expect(response.status).toBe(401);
  });

  it("accepts gzip bodies and enforces the size limit after inflating", async () => {
    const { env } = createTestContext();
    const plain = bytesOf(JSON.stringify({ id: "evt_gz", type: "gzip" }));
    const compressed = await gzip(plain);
    const response = await postOps(env, compressed, { encoding: "gzip" });
    expect(response.status).toBe(200);
    const result = (await response.json()) as { accepted: number };
    expect(result.accepted).toBe(1);
  });

  it("rejects a body that decompresses past 1 MB", async () => {
    const { env } = createTestContext();
    const huge = new Uint8Array(1024 * 1024 + 1);
    huge.fill(0x20);
    const compressed = await gzip(huge);
    const response = await postOps(env, compressed, { encoding: "gzip" });
    expect(response.status).toBe(413);
  });

  it("rejects a raw body over 1 MB", async () => {
    const { env } = createTestContext();
    const huge = new Uint8Array(1024 * 1024 + 1);
    const response = await postOps(env, huge);
    expect(response.status).toBe(413);
  });

  it("is idempotent for a repeated event id inside the signing window", async () => {
    const { env, db } = createTestContext();
    const body = bytesOf(JSON.stringify({ id: "evt_same", type: "deploy" }));
    expect((await postOps(env, body)).status).toBe(200);
    const second = await postOps(env, body);
    expect(second.status).toBe(200);
    const result = (await second.json()) as { accepted: number; duplicates: number };
    expect(result.accepted).toBe(0);
    expect(result.duplicates).toBe(1);
    const count = db.one<{ c: number }>("SELECT COUNT(*) AS c FROM ops_events WHERE id = ?", "evt_same");
    expect(count?.c).toBe(1);
  });

  it("rejects an unsupported content encoding", async () => {
    const { env } = createTestContext();
    const body = bytesOf(JSON.stringify({ type: "deploy" }));
    const response = await postOps(env, body, { encoding: "br" });
    expect(response.status).toBe(415);
  });

  it("returns 503 when ops ingest is not configured", async () => {
    const { env } = createTestContext();
    const unconfigured: Env = { ...env, OPS_INGEST_SECRET: undefined };
    const body = bytesOf(JSON.stringify({ type: "deploy" }));
    const response = await postOps(unconfigured, body);
    expect(response.status).toBe(503);

    const blankSecret: Env = { ...env, OPS_INGEST_SECRET: "   " };
    const blankRes = await postOps(blankSecret, body);
    expect(blankRes.status).toBe(503);
  });

  it("rejects a future timestamp outside the 300 second window", async () => {
    const { env } = createTestContext();
    const body = bytesOf(JSON.stringify({ type: "deploy" }));
    const future = String(Math.floor(Date.now() / 1000) + 301);
    const response = await postOps(env, body, { timestamp: future, signature: await sign(future, body) });
    expect(response.status).toBe(401);
  });

  it("rejects an oversized body even when Content-Length lies", async () => {
    const { env } = createTestContext();
    const huge = new Uint8Array(1024 * 1024 + 1);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await sign(timestamp, huge);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(huge);
        controller.close();
      },
    });
    const response = await app.request(
      "/v1/ops/events",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "16",
          "x-ops-timestamp": timestamp,
          "x-ops-signature": `sha256=${signature}`,
        },
        body: stream,
        // @ts-expect-error Node fetch supports duplex for streaming request bodies.
        duplex: "half",
      },
      env,
    );
    expect(response.status).toBe(413);
  });

  it("enforces durable daily per-workspace event and byte quotas", async () => {
    const { env: baseEnv, db } = createTestContext();
    const env = { ...baseEnv, OPS_DAILY_EVENTS_CAP: "2", OPS_DAILY_BYTES_CAP: "1000000" } as Env;
    const twoEvents = bytesOf(
      JSON.stringify({ events: [{ id: "quota_1", type: "deploy" }, { id: "quota_2", type: "deploy" }] }),
    );
    expect((await postOps(env, twoEvents, { ip: "198.51.100.51" })).status).toBe(200);
    const oneEvent = bytesOf(JSON.stringify({ events: [{ id: "quota_3", type: "deploy" }] }));
    const limited = await postOps(env, oneEvent, { ip: "198.51.100.52" });
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(db.one<{ ops_events: number }>("SELECT ops_events FROM workspace_daily_quotas WHERE workspace_id = 'workspace'")?.ops_events).toBe(2);

    const { env: byteBase, db: byteDb } = createTestContext();
    const byteEnv = { ...byteBase, OPS_DAILY_EVENTS_CAP: "0", OPS_DAILY_BYTES_CAP: "12" } as Env;
    const oversized = bytesOf(JSON.stringify({ events: [{ id: "quota_b1", type: "deploy" }] }));
    const byteLimited = await postOps(byteEnv, oversized, { ip: "198.51.100.53" });
    expect(byteLimited.status).toBe(429);
    expect(((await byteLimited.json()) as { error: { code: string } }).error.code).toBe("quota_exceeded");
    expect(byteDb.query("SELECT * FROM workspace_daily_quotas")).toHaveLength(0);
  });

  it("does not count cached quota rejections against events when quota is disabled", async () => {
    const { env: baseEnv } = createTestContext();
    const env = {
      ...baseEnv,
      OPS_DAILY_EVENTS_CAP: "0",
      OPS_DAILY_BYTES_CAP: "0",
    } as Env;
    const body = bytesOf(JSON.stringify({ events: [{ id: "quota_disabled_1", type: "deploy" }] }));
    const res = await postOps(env, body, { ip: "198.51.100.54" });
    expect(res.status).toBe(200);
  });

  it("falls back to global ops secret for a non-device bearer header", async () => {
    const { env, db } = createTestContext();
    const body = bytesOf(JSON.stringify({ events: [{ id: "evt_legacy_bearer", type: "deploy" }] }));
    const response = await postOps(env, body, {
      authorization: "Bearer legacy-agent-token-not-a-device",
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { accepted: number }).accepted).toBe(1);
    expect(db.one<{ workspace_id: string }>("SELECT workspace_id FROM ops_events WHERE id = 'evt_legacy_bearer'")?.workspace_id).toBe("workspace");
  });

  it("rate limits global-secret ops ingest per IP", async () => {
    const { env } = createTestContext();
    const body = bytesOf(JSON.stringify({ events: [] }));
    const ip = "198.51.100.23";
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await sign(timestamp, body);
    for (let i = 0; i < 60; i += 1) {
      const res = await postOps(env, body, { timestamp, signature, ip });
      expect(res.status, `request ${i + 1}`).toBe(200);
    }
    const limited = await postOps(env, body, { timestamp, signature, ip });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
  });

  it("lists ops events with unresolved filtering and computes factory summary and digests", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const builder = await seedIdentity(db, "@builder", "builder");

    const batch = bytesOf(
      JSON.stringify({
        events: [
          { id: "e_broken", kind: "broken", repo: "acme/api", title: "Build failed" },
          { id: "e_fixed", kind: "fixed", repo: "acme/api", title: "Build recovered", resolves: "e_broken" },
          { id: "e_needs", kind: "needs_you", repo: "acme/web", title: "Approve release" },
          { id: "e_merged", kind: "merged", repo: "acme/web", title: "Merged #42" },
          { id: "e_robot", kind: "robot", repo: "acme/web", title: "Agent run" },
        ],
      }),
    );
    expect((await postOps(env, batch)).status).toBe(200);
    expect(db.one<{ resolves: string | null }>("SELECT resolves FROM ops_events WHERE id = 'e_fixed'")?.resolves).toBe(
      "e_broken",
    );
    expect(db.one<{ resolves: string | null }>("SELECT resolves FROM ops_events WHERE id = 'e_broken'")?.resolves).toBeNull();

    const listRes = await app.request("/v1/ops/events?limit=20", {
      headers: { authorization: `Bearer ${owner.token}` },
    }, env);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { events: Array<{ id: string; resolved: boolean }> };
    expect(listBody.events).toHaveLength(5);
    expect(listBody.events.find((e) => e.id === "e_broken")?.resolved).toBe(true);

    const unresolvedRes = await app.request("/v1/ops/events?unresolved=1", {
      headers: { authorization: `Bearer ${owner.token}` },
    }, env);
    const unresolvedBody = (await unresolvedRes.json()) as { events: Array<{ id: string }> };
    expect(unresolvedBody.events.map((e) => e.id)).toEqual(["e_needs"]);

    const summaryRes = await app.request("/v1/ops/summary?window_hours=24", {
      headers: { authorization: `Bearer ${owner.token}` },
    }, env);
    expect(summaryRes.status).toBe(200);
    const summaryBody = (await summaryRes.json()) as {
      summary: {
        stages: Array<{ id: string; count: number }>;
        merges_per_hour: number;
        break_fix_ratio: number | null;
        repos: Array<{ repo: string; count: number }>;
        considered: number;
      };
    };
    expect(summaryBody.summary.considered).toBe(5);
    expect(summaryBody.summary.stages.find((s) => s.id === "merge")?.count).toBe(1);
    expect(summaryBody.summary.stages.find((s) => s.id === "verdict")?.count).toBe(2);
    expect(summaryBody.summary.break_fix_ratio).toBe(0.5);
    expect(summaryBody.summary.repos[0]?.repo).toBe("acme/web");

    const digestBody = bytesOf(
      JSON.stringify({
        id: "dig_2026_12_19",
        date: "2026-12-19",
        title: "Daily summary",
        summary: "Merged 1 PR, 1 unresolved alert.",
        items: [{ repo: "acme/web", status: "ok" }],
      }),
    );
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await sign(ts, digestBody);
    const signedDigestRes = await app.request(
      "/v1/ops/digests",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ops-timestamp": ts,
          "x-ops-signature": `sha256=${sig}`,
        },
        body: digestBody,
      },
      env,
    );
    expect(signedDigestRes.status).toBe(200);

    const builderDigestRes = await app.request(
      "/v1/ops/digests",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${builder.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Nope", summary: "Blocked" }),
      },
      env,
    );
    expect(builderDigestRes.status).toBe(403);

    const getDigests = await app.request("/v1/ops/digests", {
      headers: { authorization: `Bearer ${owner.token}` },
    }, env);
    expect(getDigests.status).toBe(200);
    const digestsJson = (await getDigests.json()) as { digests: Array<{ id: string; title: string }> };
    expect(digestsJson.digests).toHaveLength(1);
    expect(digestsJson.digests[0]?.title).toBe("Daily summary");
  });
});
