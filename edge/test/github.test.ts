import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { createTestContext, seedIdentity } from "./harness";
import type { Env } from "../src/types";

const encoder = new TextEncoder();
const TEST_GH_SECRET = "test-github-webhook-secret-placeholder";

async function signGithub(body: Uint8Array<ArrayBuffer>, secret = TEST_GH_SECRET): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, body);
  return "sha256=" + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function makeEnv(base: Env, secret: string | null = TEST_GH_SECRET): Env {
  return { ...base, GITHUB_WEBHOOK_SECRET: secret ?? undefined };
}

describe("github webhooks", () => {
  it("returns 503 when GITHUB_WEBHOOK_SECRET is unset and 401 on bad signature", async () => {
    const { env } = createTestContext();
    const raw = encoder.encode("{}") as Uint8Array<ArrayBuffer>;
    const missing = await app.request(
      "/v1/webhooks/github",
      { method: "POST", headers: { "x-hub-signature-256": await signGithub(raw) }, body: raw },
      makeEnv(env, null),
    );
    expect(missing.status).toBe(503);

    const bad = await app.request(
      "/v1/webhooks/github",
      { method: "POST", headers: { "x-hub-signature-256": `sha256=${"0".repeat(64)}` }, body: raw },
      makeEnv(env),
    );
    expect(bad.status).toBe(401);
  });

  it("ingests pull_request open/merge on both routes, deduplicates delivery IDs, and transitions cards", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const ghEnv = makeEnv(env);

    const createCard = await app.request(
      "/v1/cards",
      {
        method: "POST",
        headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Implement webhook receiver",
          status: "running",
          description: "Branch feat/gh-webhook",
        }),
      },
      ghEnv,
    );
    const { card } = (await createCard.json()) as { card: { id: string } };

    const prOpenedBody = encoder.encode(
      JSON.stringify({
        action: "opened",
        repository: { full_name: "acme/edge-api", default_branch: "main" },
        pull_request: {
          number: 12,
          title: "Add webhook receiver",
          merged: false,
          html_url: "https://github.com/acme/edge-api/pull/12",
          head: { ref: "feat/gh-webhook" },
        },
      }),
    ) as Uint8Array<ArrayBuffer>;

    const openRes = await app.request(
      "/api/webhooks/github",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "deliv-open-1",
          "x-hub-signature-256": await signGithub(prOpenedBody),
        },
        body: prOpenedBody,
      },
      ghEnv,
    );
    expect(openRes.status).toBe(200);
    const openJson = (await openRes.json()) as { accepted: number; transitioned_cards: number };
    expect(openJson.accepted).toBe(1);
    expect(openJson.transitioned_cards).toBe(1);

    const dupRes = await app.request(
      "/v1/webhooks/github",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "deliv-open-1",
          "x-hub-signature-256": await signGithub(prOpenedBody),
        },
        body: prOpenedBody,
      },
      ghEnv,
    );
    expect(dupRes.status).toBe(200);
    expect(((await dupRes.json()) as { duplicates: number }).duplicates).toBe(1);

    expect(
      db.one<{ status: string }>("SELECT status FROM cards WHERE id = ?", card.id)?.status,
    ).toBe("review");

    const prMergedBody = encoder.encode(
      JSON.stringify({
        action: "closed",
        repository: { full_name: "acme/edge-api", default_branch: "main" },
        pull_request: {
          number: 12,
          title: "Add webhook receiver",
          merged: true,
          html_url: "https://github.com/acme/edge-api/pull/12",
          head: { ref: "feat/gh-webhook" },
        },
      }),
    ) as Uint8Array<ArrayBuffer>;
    const mergeRes = await app.request(
      "/v1/webhooks/github",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "deliv-merge-1",
          "x-hub-signature-256": await signGithub(prMergedBody),
        },
        body: prMergedBody,
      },
      ghEnv,
    );
    expect(mergeRes.status).toBe(200);
    expect(
      db.one<{ status: string }>("SELECT status FROM cards WHERE id = ?", card.id)?.status,
    ).toBe("done");

    const ciFailBody = encoder.encode(
      JSON.stringify({
        repository: { full_name: "acme/edge-api", default_branch: "main" },
        workflow_run: {
          name: "ci",
          conclusion: "failure",
          head_branch: "main",
          html_url: "https://github.com/acme/edge-api/actions/runs/99",
        },
      }),
    ) as Uint8Array<ArrayBuffer>;
    await app.request(
      "/v1/webhooks/github",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "workflow_run",
          "x-github-delivery": "deliv-ci-fail",
          "x-hub-signature-256": await signGithub(ciFailBody),
        },
        body: ciFailBody,
      },
      ghEnv,
    );

    const shipRes = await app.request("/v1/ship", {
      headers: { authorization: `Bearer ${owner.token}` },
    }, ghEnv);
    expect(shipRes.status).toBe(200);
    const shipJson = (await shipRes.json()) as {
      repos: Array<{ repo: string; state: string; failing_checks: number; last_error: string | null }>;
      counts: { error: number };
    };
    expect(shipJson.counts.error).toBe(1);
    expect(shipJson.repos[0]?.repo).toBe("acme/edge-api");
    expect(shipJson.repos[0]?.state).toBe("error");
    expect(shipJson.repos[0]?.last_error).toContain("ci failure");

    const ciPassBody = encoder.encode(
      JSON.stringify({
        repository: { full_name: "acme/edge-api", default_branch: "main" },
        workflow_run: {
          name: "ci",
          conclusion: "success",
          head_branch: "main",
          html_url: "https://github.com/acme/edge-api/actions/runs/100",
        },
      }),
    ) as Uint8Array<ArrayBuffer>;
    await app.request(
      "/v1/webhooks/github",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "workflow_run",
          "x-github-delivery": "deliv-ci-pass",
          "x-hub-signature-256": await signGithub(ciPassBody),
        },
        body: ciPassBody,
      },
      ghEnv,
    );

    const shipAfter = await app.request("/v1/ship", {
      headers: { authorization: `Bearer ${owner.token}` },
    }, ghEnv);
    const afterJson = (await shipAfter.json()) as {
      repos: Array<{ state: string; failing_checks: number; last_error: string | null }>;
    };
    expect(afterJson.repos[0]?.state).toBe("ok");
    expect(afterJson.repos[0]?.failing_checks).toBe(0);
    expect(afterJson.repos[0]?.last_error).toBeNull();
  });
});
