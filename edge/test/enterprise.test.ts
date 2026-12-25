import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { call, createTestContext, seedIdentity } from "./harness";
import {
  collectCompanySnapshot,
  probeHttpHealth,
  runCollector,
} from "../scripts/enterprise_collector";
import {
  buildSheetSyncPlan,
  createServiceAccountJwt,
  sanitizeSheetTitle,
  parseCliArgs,
  syncToGoogleSheet,
} from "../scripts/sync_to_gsheet";
import type { EnterpriseSheetExport } from "../src/enterprise";
import type { Env } from "../src/types";

interface RpcEnvelope {
  jsonrpc: string;
  id: unknown;
  result?: {
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type: string; text: string }>;
  };
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

async function callMcpTool(
  env: Env,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ status: number; body: RpcEnvelope }> {
  const res = await call(app, env, "/mcp", {
    method: "POST",
    token,
    body: {
      jsonrpc: "2.0",
      id: `call-${name}`,
      method: "tools/call",
      params: { name, arguments: args },
    },
  });
  return { status: res.status, body: (await res.json()) as RpcEnvelope };
}

describe("Enterprise Single Source of Truth (Migration 0006 + REST + MCP + Sheet Export)", () => {
  it("seeds all 23 SnxwFairies Enterprise companies idempotently and exposes v_enterprise_master", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");

    const res = await call(app, env, "/v1/enterprise/overview", { token: owner.token });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      totals: { total_companies: number; unknown_count: number };
      companies: Array<{ slug: string; name: string; repo: string; uptime_status: string }>;
    };
    expect(data.totals.total_companies).toBe(23);
    expect(data.totals.unknown_count).toBe(23);
    const slugs = data.companies.map((c) => c.slug);
    for (const required of [
      "cctverp.com",
      "cctverp.info",
      "hexabid.in",
      "hexabid.co.in",
      "revorai.in",
      "verbaa.in",
      "myworkid.in",
      "snxwfairies.com",
      "snxwboard",
      "wand.snxwfairies.com",
      "accounts.snxwfairies.com",
      "billing.snxwfairies.com",
      "status.snxwfairies.com",
      "dailyflower.in",
      "fairfund.in",
      "megasure.in",
      "msmeexchange.com",
      "amrutsaiplaza.com",
      "biz2khandelwal.com",
      "biz2pilot.com",
      "hexatechpl.com",
      "khandelwalmahilamandal.com",
      "oikonomia.in",
    ]) {
      expect(slugs).toContain(required);
    }

    db.db.exec(readFileSync(new URL("../migrations/0006_enterprise_sot.sql", import.meta.url), "utf8"));
    const countRow = db.one<{ c: number }>("SELECT COUNT(*) AS c FROM enterprise_companies");
    expect(countRow?.c).toBe(23);
  });

  it("enforces authentication and read-only observer permissions across REST and MCP", async () => {
    const { env, db } = createTestContext();
    const observer = await seedIdentity(db, "@observer", "observer");

    const unauth = await call(app, env, "/v1/enterprise/overview");
    expect(unauth.status).toBe(401);

    const obsRead = await call(app, env, "/v1/enterprise/overview", { token: observer.token });
    expect(obsRead.status).toBe(200);

    const obsSheet = await call(app, env, "/v1/enterprise/sheet-export", { token: observer.token });
    expect(obsSheet.status).toBe(200);

    for (const [path, body] of [
      ["/v1/enterprise/companies/cctverp.com/health", { uptime_status: "up" }],
      ["/v1/enterprise/companies/cctverp.com/work", { title: "Blocked write" }],
      ["/v1/enterprise/companies/cctverp.com/facts", { title: "Blocked fact" }],
      ["/v1/enterprise/companies/cctverp.com/kpis", { period: "2026-12", mrr_inr: 100 }],
    ] as const) {
      const denied = await call(app, env, path, { method: "POST", token: observer.token, body });
      expect(denied.status).toBe(403);
    }

    const mcpRead = await callMcpTool(env, observer.token, "snxw_enterprise_overview", {});
    expect(mcpRead.status).toBe(200);
    expect(mcpRead.body.error).toBeUndefined();

    const mcpWrite = await callMcpTool(env, observer.token, "snxw_upsert_work_item", {
      company_slug: "cctverp.com",
      title: "Observer cannot write",
    });
    expect(mcpWrite.status).toBe(403);
    expect(mcpWrite.body.error?.data?.reason).toBe("forbidden");
  });

  it("supports all 4 structured sections via REST, idempotent upserts, filtering, and sheet-export", async () => {
    const { env, db } = createTestContext();
    const builder = await seedIdentity(db, "@builder", "builder");

    const h1 = await call(app, env, "/v1/enterprise/companies/cctverp.com/health", {
      method: "POST",
      token: builder.token,
      body: {
        uptime_status: "degraded",
        http_status: 503,
        latency_ms: 4200,
        neon_db_size_mb: 310.5,
        ci_status: "failing",
        open_prs: 3,
        active_alerts: 2,
        alert_summary: "Initial spike",
        checked_at: "2020-12-25T10:00:00Z",
      },
    });
    expect(h1.status).toBe(200);

    const h2 = await call(app, env, "/v1/enterprise/companies/cctverp.com/health", {
      method: "POST",
      token: builder.token,
      body: {
        uptime_status: "up",
        http_status: 200,
        latency_ms: 124,
        neon_db_size_mb: 322.75,
        ci_status: "passing",
        open_prs: 2,
        last_deploy_sha: "abc123def456",
        active_alerts: 0,
        checked_at: "2020-12-25T12:00:00Z",
      },
    });
    expect(h2.status).toBe(200);

    const wCreate = await call(app, env, "/v1/enterprise/companies/cctverp.com/work", {
      method: "POST",
      token: builder.token,
      body: {
        external_key: "ga-suite",
        title: "GA pytest verification",
        agent_or_owner: "@builder",
        status: "in_progress",
        priority: "urgent",
        pr_url: "https://github.com/SnxwFairies-Innovations-Private-Limited/cctverp.com/pull/42",
        e2e_status: "running",
      },
    });
    expect(wCreate.status).toBe(200);
    const createdWork = (await wCreate.json()) as { work_item: { id: string }; created: boolean };
    expect(createdWork.created).toBe(true);

    const wUpsert = await call(app, env, "/v1/enterprise/companies/cctverp.com/work", {
      method: "POST",
      token: builder.token,
      body: {
        external_key: "ga-suite",
        status: "blocked",
        e2e_status: "fail",
        blockers: "Flaky invoice webhook test",
        result_summary: "148/150 passing",
      },
    });
    expect(wUpsert.status).toBe(200);
    const updatedWork = (await wUpsert.json()) as {
      work_item: { id: string; title: string; status: string; e2e_status: string };
      created: boolean;
    };
    expect(updatedWork.created).toBe(false);
    expect(updatedWork.work_item.id).toBe(createdWork.work_item.id);
    expect(updatedWork.work_item.title).toBe("GA pytest verification");
    expect(updatedWork.work_item.status).toBe("blocked");
    expect(updatedWork.work_item.e2e_status).toBe("fail");

    const byId = await call(app, env, "/v1/enterprise/companies/cctverp.com/work", {
      method: "POST", token: builder.token, body: { id: updatedWork.work_item.id, result_summary: "Rechecking" },
    });
    expect(await byId.json()).toMatchObject({ created: false, work_item: { external_key: "ga-suite", result_summary: "Rechecking" } });
    expect((await call(app, env, "/v1/enterprise/companies/snxwboard/work", {
      method: "POST", token: builder.token, body: { id: updatedWork.work_item.id, status: "done" },
    })).status).toBe(404);

    const badPr = await call(app, env, "/v1/enterprise/companies/cctverp.com/work", {
      method: "POST",
      token: builder.token,
      body: { title: "Bad link", pr_url: "javascript:alert(1)" },
    });
    expect(badPr.status).toBe(400);

    const owner = await seedIdentity(db, "@owner", "owner");
    const f1 = await call(app, env, "/v1/enterprise/companies/cctverp.com/facts", {
      method: "POST",
      token: owner.token,
      body: {
        external_key: "ga-lock",
        kind: "owner_approval",
        title: "Lock GA release schema",
        detail: "Approved on 2026-12-25",
        decided_by: "@owner",
      },
    });
    expect(f1.status).toBe(200);
    const update = { external_key: "ga-lock", detail: "Confirmed" };
    const factUrl = "/v1/enterprise/companies/cctverp.com/facts";
    expect((await call(app, env, factUrl, { token: builder.token, method: "POST", body: update })).status).toBe(403);
    const changed = await call(app, env, factUrl, { token: owner.token, method: "POST", body: update });
    expect(await changed.json()).toMatchObject({ created: false, fact_decision: { detail: "Confirmed" } });

    const f2 = await call(app, env, "/v1/enterprise/companies/cctverp.com/facts", {
      method: "POST",
      token: builder.token,
      body: {
        external_key: "pricing-q",
        kind: "open_question",
        title: "Confirm annual billing discount tier",
        detail: "15% vs 20% for multi-branch CCTV dealers",
      },
    });
    expect(f2.status).toBe(200);

    const k1 = await call(app, env, "/v1/enterprise/companies/cctverp.com/kpis", {
      method: "POST",
      token: builder.token,
      body: {
        period: "2026-12",
        active_tenants: 40,
        active_users: 380,
        mrr_inr: 175000,
        revenue_inr: 180000,
        db_cost_savings_inr: 25000,
      },
    });
    expect(k1.status).toBe(200);

    const k2 = await call(app, env, "/v1/enterprise/companies/cctverp.com/kpis", {
      method: "POST",
      token: builder.token,
      body: {
        period: "2026-12",
        active_tenants: 44,
        mrr_inr: 192000,
        db_cost_savings_inr: 29500,
      },
    });
    expect(k2.status).toBe(200);
    const k2Json = (await k2.json()) as { kpi: { active_tenants: number; active_users: number }; created: boolean };
    expect(k2Json.created).toBe(false);
    expect(k2Json.kpi.active_tenants).toBe(44);
    expect(k2Json.kpi.active_users).toBe(380);

    const detailRes = await call(app, env, "/v1/enterprise/companies/cctverp.com", {
      token: builder.token,
    });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      company: { slug: string };
      overview: {
        uptime_status: string;
        latency_ms: number;
        neon_db_size_mb: number;
        blocked_work_items: number;
        e2e_failing_items: number;
        open_questions_count: number;
        owner_approvals_count: number;
        active_tenants: number;
        mrr_inr: number;
        db_cost_savings_inr: number;
      };
      health_history: unknown[];
      work_items: unknown[];
      facts_decisions: unknown[];
      kpis: unknown[];
    };
    expect(detail.company.slug).toBe("cctverp.com");
    expect(detail.overview.uptime_status).toBe("up");
    expect(detail.overview.latency_ms).toBe(124);
    expect(detail.overview.neon_db_size_mb).toBe(322.75);
    expect(detail.overview.blocked_work_items).toBe(1);
    expect(detail.overview.e2e_failing_items).toBe(1);
    expect(detail.overview.open_questions_count).toBe(1);
    expect(detail.overview.owner_approvals_count).toBe(1);
    expect(detail.overview.active_tenants).toBe(44);
    expect(detail.overview.mrr_inr).toBe(192000);
    expect(detail.overview.db_cost_savings_inr).toBe(29500);
    expect(detail.health_history).toHaveLength(2);
    expect(detail.work_items).toHaveLength(1);
    expect(detail.facts_decisions).toHaveLength(2);
    expect(detail.kpis).toHaveLength(1);

    const missing = await call(app, env, "/v1/enterprise/companies/does-not-exist.com", {
      token: builder.token,
    });
    expect(missing.status).toBe(404);

    const fintechRes = await call(app, env, "/v1/enterprise/overview?category=fintech", {
      token: builder.token,
    });
    expect(fintechRes.status).toBe(200);
    const fintech = (await fintechRes.json()) as { companies: Array<{ slug: string }> };
    expect(fintech.companies.map((c) => c.slug)).toEqual([
      "fairfund.in",
      "megasure.in",
      "msmeexchange.com",
      "oikonomia.in",
      "biz2pilot.com",
    ]);

    const exportRes = await call(app, env, "/v1/enterprise/sheet-export", {
      token: builder.token,
    });
    expect(exportRes.status).toBe(200);
    const exported = (await exportRes.json()) as EnterpriseSheetExport;
    expect(exported.master_tab.name).toBe("Master Overview");
    expect(exported.master_tab.rows).toHaveLength(23);
    expect(exported.company_tabs).toHaveLength(23);
    const cctvTab = exported.company_tabs.find((t) => t.slug === "cctverp.com");
    expect(cctvTab).toBeDefined();
    expect(cctvTab!.sections.health.rows).toHaveLength(2);
    expect(cctvTab!.sections.work.rows).toHaveLength(1);
    expect(cctvTab!.sections.facts.rows).toHaveLength(2);
    expect(cctvTab!.sections.kpis.rows).toHaveLength(1);
  });

  it("supports all 5 Enterprise MCP tools end-to-end", async () => {
    const { env, db } = createTestContext();
    const builder = await seedIdentity(db, "@mcp-agent", "builder");

    const hRes = await callMcpTool(env, builder.token, "snxw_upsert_company_health", {
      company_slug: "snxwboard",
      uptime_status: "up",
      http_status: 200,
      latency_ms: 42,
      neon_db_size_mb: 14.2,
      ci_status: "passing",
      open_prs: 1,
    });
    expect(hRes.status).toBe(200);
    expect(hRes.body.error).toBeUndefined();
    expect((hRes.body.result?.structuredContent?.snapshot as { source: string }).source).toBe("mcp");

    const wRes = await callMcpTool(env, builder.token, "snxw_upsert_work_item", {
      company_slug: "snxwboard",
      external_key: "enterprise-sot-pr",
      title: "Enterprise SoT + Sheet Mirror",
      status: "review",
      e2e_status: "pass",
      result_summary: "All tests green",
    });
    expect(wRes.status).toBe(200);
    expect(wRes.body.error).toBeUndefined();

    const fRes = await callMcpTool(env, builder.token, "snxw_record_fact_decision", {
      company_slug: "snxwboard",
      external_key: "no-md-sprawl",
      kind: "arch_rule",
      title: "No scattered markdown reports",
      detail: "All work and facts live in SnxwBoard D1 DB.",
    });
    expect(fRes.status).toBe(200);
    expect(fRes.body.error).toBeUndefined();

    const kRes = await callMcpTool(env, builder.token, "snxw_upsert_company_kpi", {
      company_slug: "snxwboard",
      period: "2026-12",
      active_tenants: 23,
      active_users: 45,
      db_cost_savings_inr: 18000,
    });
    expect(kRes.status).toBe(200);
    expect(kRes.body.error).toBeUndefined();

    const overviewRes = await callMcpTool(env, builder.token, "snxw_enterprise_overview", {
      search: "snxwboard",
    });
    expect(overviewRes.status).toBe(200);
    const overviewData = overviewRes.body.result?.structuredContent as {
      companies: Array<{ slug: string; uptime_status: string; active_tenants: number }>;
    };
    expect(overviewData.companies).toHaveLength(1);
    expect(overviewData.companies[0].slug).toBe("snxwboard");
    expect(overviewData.companies[0].uptime_status).toBe("up");
    expect(overviewData.companies[0].active_tenants).toBe(23);

    const detailRes = await callMcpTool(env, builder.token, "snxw_enterprise_overview", {
      company_slug: "snxwboard",
    });
    expect(detailRes.status).toBe(200);
    const detailData = detailRes.body.result?.structuredContent as {
      work_items: unknown[];
      facts_decisions: unknown[];
      kpis: unknown[];
    };
    expect(detailData.work_items).toHaveLength(1);
    expect(detailData.facts_decisions).toHaveLength(1);
    expect(detailData.kpis).toHaveLength(1);
  });
});

describe("Enterprise Collector & Google Sheets Sync", () => {
  it("falls back to homepage when /health returns 404 and detects failing CI + Neon DB size", async () => {
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://example.in/health") return new Response("Not Found", { status: 404 });
      if (url === "https://example.in/") return new Response("OK", { status: 200 });
      if (url.startsWith("https://console.neon.tech/api/v2/projects/proj_123")) {
        return new Response(
          JSON.stringify({ project: { synthetic_storage_size: 256 * 1024 * 1024 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const fakeExec = async (_cmd: string, args: string[]) => {
      if (args[0] === "pr") return JSON.stringify([{ number: 1 }, { number: 2 }]);
      if (args[0] === "run") {
        return JSON.stringify([
          {
            status: "completed",
            conclusion: "failure",
            headSha: "deadbeef1234567890",
            updatedAt: "2026-12-25T11:30:00Z",
          },
        ]);
      }
      return "[]";
    };

    const httpOnly = await probeHttpHealth(
      {
        slug: "example.in",
        name: "Example",
        domain: "example.in",
        repo: null,
        health_url: "https://example.in/health",
        neon_project_id: null,
      },
      fakeFetch,
      3000,
    );
    expect(httpOnly.uptime_status).toBe("up");
    expect(httpOnly.http_status).toBe(200);

    const snapshot = await collectCompanySnapshot(
      {
        slug: "example.in",
        name: "Example",
        domain: "example.in",
        repo: "org/example.in",
        health_url: "https://example.in/health",
        neon_project_id: "proj_123",
      },
      {
        neonApiKey: "neon_test_key",
        timeoutMs: 3000,
        fetchImpl: fakeFetch,
        execImpl: fakeExec,
      },
    );
    expect(snapshot.uptime_status).toBe("up");
    expect(snapshot.neon_db_size_mb).toBe(256);
    expect(snapshot.ci_status).toBe("failing");
    expect(snapshot.open_prs).toBe(2);
    expect(snapshot.last_deploy_sha).toBeNull();
    expect(snapshot.active_alerts).toBe(1);
    expect(snapshot.alert_summary).toContain("Latest CI run failure");
  });

  it("runs collector in --dry-run and live mode against SnxwBoard edge API", async () => {
    const { env, db } = createTestContext();
    const collector = await seedIdentity(db, "@collector", "builder");

    const bridgedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://api.snxwboard.test")) {
        const path = url.replace("https://api.snxwboard.test", "");
        const req = new Request(`https://api.snxwboard.test${path}`, {
          method: init?.method ?? "GET",
          headers: init?.headers,
          body: init?.body,
        });
        return app.fetch(req, env);
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const fakeExec = async (_cmd: string, args: string[]) => {
      if (args[0] === "pr") return "[]";
      return JSON.stringify([{ status: "completed", conclusion: "success", headSha: "112233445566" }]);
    };

    const dryRes = await runCollector({
      apiUrl: "https://api.snxwboard.test",
      dryRun: true,
      companyFilter: "cctverp.com",
      fetchImpl: bridgedFetch,
      execImpl: fakeExec,
    });
    expect(dryRes.dry_run).toBe(true);
    expect(dryRes.total).toBe(1);
    expect(dryRes.posted).toBe(0);
    expect(dryRes.results[0].slug).toBe("cctverp.com");
    expect(dryRes.results[0].payload.uptime_status).toBe("up");

    const liveRes = await runCollector({
      apiUrl: "https://api.snxwboard.test",
      token: collector.token,
      dryRun: false,
      companyFilter: "cctverp.com",
      fetchImpl: bridgedFetch,
      execImpl: fakeExec,
    });
    expect(liveRes.dry_run).toBe(false);
    expect(liveRes.posted).toBe(1);
    expect(liveRes.failed).toBe(0);

    const detailRes = await call(app, env, "/v1/enterprise/companies/cctverp.com", {
      token: collector.token,
    });
    const detail = (await detailRes.json()) as { health_latest: { uptime_status: string; ci_status: string } };
    expect(detail.health_latest.uptime_status).toBe("up");
    expect(detail.health_latest.ci_status).toBe("passing");
  });

  it("sanitizes tab titles, generates dry-run plan from live sheet-export, and syncs idempotently to Sheets API", async () => {
    expect(sanitizeSheetTitle("bad[name]:with/chars*?\\")).toBe("bad-name--with-chars---");

    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");

    const exportRes = await call(app, env, "/v1/enterprise/sheet-export", { token: owner.token });
    const exported = (await exportRes.json()) as EnterpriseSheetExport;

    const drySync = await syncToGoogleSheet({
      apiUrl: "https://api.snxwboard.test",
      spreadsheetId: "sheet_dry_123",
      exportPayload: exported,
      dryRun: true,
    });
    expect(drySync.dry_run).toBe(true);
    expect(drySync.tabs_synced).toBe(0);
    expect(drySync.plan.desired_tabs).toHaveLength(24);
    expect(drySync.tabs_created).toBe(0);
    expect(drySync.plan.desired_tabs[0]).toBe("Master Overview");
    expect(drySync.plan.desired_tabs).toContain("cctverp.com");

    const diffPlan = buildSheetSyncPlan("sheet_123", exported, ["Master Overview", "cctverp.com"]);
    expect(diffPlan.tabs_to_create).toHaveLength(22);
    expect(diffPlan.tabs_to_create).not.toContain("Master Overview");
    expect(diffPlan.tabs_to_create).not.toContain("cctverp.com");

    const apiCalls: Array<{ url: string; method: string; body?: unknown }> = [];
    const mockSheetsFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      apiCalls.push({ url, method, body: parsedBody });

      if (url.includes("?fields=sheets(properties")) {
        return new Response(
          JSON.stringify({
            sheets: [
              { properties: { sheetId: 0, title: "Master Overview" } },
              { properties: { sheetId: 1, title: "cctverp.com" } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const liveSync = await syncToGoogleSheet({
      apiUrl: "https://api.snxwboard.test",
      spreadsheetId: "sheet_live_999",
      googleAccessToken: "ya29.test_access_token",
      exportPayload: exported,
      dryRun: false,
      fetchImpl: mockSheetsFetch,
    });
    expect(liveSync.dry_run).toBe(false);
    expect(liveSync.tabs_synced).toBe(24);
    expect(liveSync.tabs_created).toBe(22);
    expect(apiCalls).toHaveLength(2);
    expect(apiCalls[1].url).toContain(":batchUpdate");
    const { requests } = apiCalls[1].body as { requests: Array<{ addSheet?: unknown; updateCells?: unknown }> };
    expect(requests.filter((r) => r.addSheet)).toHaveLength(22);
    expect(requests.filter((r) => r.updateCells)).toHaveLength(24);
    expect(requests[1]).toMatchObject({ updateCells: { range: { sheetId: 0 }, fields: "userEnteredValue" } });
  });

  it("signs a service account assertion with an ephemeral key", async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const pkcs8 = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);
    const bytes = new Uint8Array(pkcs8);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(bin)}\n-----END PRIVATE KEY-----`;
    const key = { client_email: "sync@example.invalid", private_key: pem };
    const jwt = await createServiceAccountJwt(key, 1700000000);
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    expect(JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")))).toMatchObject({
      aud: "https://oauth2.googleapis.com/token", iat: 1700000000, exp: 1700003600,
    });
    const { db, env } = createTestContext();
    const { token } = await seedIdentity(db, "@mirror", "observer");
    const exportPayload = await (await call(app, env, "/v1/enterprise/sheet-export", { token })).json() as EnterpriseSheetExport;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (url === "https://oauth2.googleapis.com/token") {
        expect(new URLSearchParams(String(init.body)).get("assertion")?.split(".")).toHaveLength(3);
        return Response.json({ access_token: "short-lived" });
      }
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer short-lived");
      return Response.json({ sheets: [] });
    }) as unknown as typeof fetch;
    const result = await syncToGoogleSheet({
      apiUrl: "", spreadsheetId: "target", serviceAccountJson: JSON.stringify(key), exportPayload, fetchImpl,
    });
    expect(result.tabs_synced).toBe(24);
  });
});

describe("Enterprise guardrails", () => {
  it("rejects malformed data, impersonated approvals and restricted board access", async () => {
    const { db, env } = createTestContext();
    const { token } = await seedIdentity(db, "@writer", "builder");
    const post = (section: string, body: Record<string, unknown>) =>
      call(app, env, `/v1/enterprise/companies/snxwboard/${section}`, { token, method: "POST", body });
    expect((await post("health", { checked_at: "yesterday" })).status).toBe(400);
    expect((await post("kpis", { active_users: true })).status).toBe(400);
    expect((await post("work", { title: "sample", external_key: "x".repeat(161) })).status).toBe(400);
    const approval = { title: "Sample", kind: "owner_approval", decided_by: "@owner" };
    expect((await post("facts", approval)).status).toBe(403);
    expect((await callMcpTool(env, token, "snxw_record_fact_decision", {
      company_slug: "snxwboard", ...approval,
    })).status).toBe(403);
    db.db.exec("UPDATE identities SET board_view = 'mine' WHERE handle = '@writer'");
    expect((await call(app, env, "/v1/enterprise/sheet-export", { token })).status).toBe(403);
    expect((await callMcpTool(env, token, "snxw_enterprise_overview")).status).toBe(403);
  });

  it("collects every seed offline and separates CI from the last successful deployment", async () => {
    const options = { apiUrl: "https://test.invalid", dryRun: true, skipHttp: true };
    const result = await runCollector({ ...options, skipGh: true });
    expect(result.total).toBe(23);
    expect(result.posted).toBe(0);
    const run = await runCollector({ ...options, companyFilter: "snxwboard", execImpl: async (_cmd, args) =>
      args[0] === "pr" ? "[]" : JSON.stringify([
        { workflowName: "deploy-preview", conclusion: "success", headSha: "preview" },
        { workflowName: "CI", status: "queued" },
        { workflowName: "deploy-edge", conclusion: "success", headSha: "released" },
      ]),
    });
    expect(run.results[0].payload).toMatchObject({ ci_status: "running", last_deploy_sha: "released" });
    await expect(runCollector({ ...options, dryRun: false })).rejects.toThrow("SNXWBOARD_TOKEN");
  });

  it("plans a create dry run offline and allows only the export GET with a board token", async () => {
    const { env, db } = createTestContext();
    const { token } = await seedIdentity(db, "@mirror", "observer");
    const apiUrl = "https://test.invalid";
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push(url);
      return app.fetch(new Request(url, init), env);
    }) as unknown as typeof fetch;
    const options = { apiUrl, spreadsheetId: "", snxwToken: token, fetchImpl, ...parseCliArgs(["--dry-run", "--create"]) };
    const result = await syncToGoogleSheet(options);
    expect(result.plan.desired_tabs).toHaveLength(24);
    expect(result.tabs_created).toBe(0);
    expect(calls).toEqual([apiUrl + "/v1/enterprise/sheet-export"]);
    await expect(syncToGoogleSheet({ ...options, spreadsheetId: "existing" })).rejects.toThrow("--create");
    await expect(syncToGoogleSheet({ ...options, dryRun: false })).rejects.toThrow("ACCESS_TOKEN");
    await expect(syncToGoogleSheet({ ...options, create: false, dryRun: false })).rejects.toThrow("SPREADSHEET_ID");
    expect(() => parseCliArgs(["--dryrun"])).toThrow();
    expect(() => parseCliArgs(["--export-file", "--dry-run"])).toThrow();
    expect(parseCliArgs(["--dry-run", "--export-file", "fixture.json"]).exportFile).toBe("fixture.json");
  });

  it("creates a workbook once and replaces literal cell values without touching other tabs", async () => {
    const { env, db } = createTestContext();
    const { token } = await seedIdentity(db, "@mirror", "observer");
    const res = await call(app, env, "/v1/enterprise/sheet-export", { token });
    const exportPayload = await res.json() as EnterpriseSheetExport;
    exportPayload.company_tabs[0].rows.push(["=1+1", 7, true]);
    const calls: string[] = [];
    const meta = {
      spreadsheetId: "new-id",
      sheets: ["Master Overview", ...exportPayload.company_tabs.map((tab) => tab.slug)]
        .map((title, sheetId) => ({ properties: { title, sheetId } })),
    };
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push(url);
      if (url.endsWith("/spreadsheets")) {
        expect(JSON.parse(String(init.body)).sheets).toHaveLength(24);
        return Response.json(meta);
      }
      if (url.includes("?fields=")) {
        return Response.json({ sheets: [...meta.sheets, { properties: { sheetId: 500, title: "Private" } }] });
      }
      expect(url).toMatch(/new-id:batchUpdate$/);
      const body = String(init.body);
      expect(body).not.toContain("addSheet");
      expect(body).not.toContain('"sheetId":500');
      expect(body).toContain('"stringValue":"=1+1"');
      expect(body).toContain('"numberValue":7');
      expect(body).toContain('"boolValue":true');
      expect(body).not.toContain("formulaValue");
      return Response.json({});
    }) as unknown as typeof fetch;
    const options = { apiUrl: "", exportPayload, spreadsheetId: "", googleAccessToken: "fake", fetchImpl };
    const dry = await syncToGoogleSheet({ ...options, dryRun: true });
    expect(calls).toHaveLength(0);
    expect(dry.plan.total_rows).toBeGreaterThan(24);
    const first = await syncToGoogleSheet({ ...options, create: true });
    expect(first.tabs_created).toBe(24);
    const second = await syncToGoogleSheet({ ...options, spreadsheetId: first.spreadsheet_id });
    expect(second.tabs_created).toBe(0);
    expect(calls).toHaveLength(4);
    await expect(syncToGoogleSheet({ ...options, spreadsheetId: "existing",
      fetchImpl: (async () => new Response("denied", { status: 403 })) as typeof fetch,
    })).rejects.toThrow("403");
  });
});
