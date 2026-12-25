#!/usr/bin/env bun
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import type {
  EnterpriseCiStatus,
  EnterpriseMasterRow,
  EnterpriseUptimeStatus,
} from "../src/types";

export interface CollectorCompanyTarget {
  slug: string;
  name: string;
  domain: string | null;
  repo: string | null;
  health_url: string | null;
  neon_project_id: string | null;
}

export interface HealthSnapshotPayload {
  uptime_status: EnterpriseUptimeStatus;
  http_status: number | null;
  latency_ms: number | null;
  neon_db_size_mb: number | null;
  ci_status: EnterpriseCiStatus;
  open_prs: number;
  last_deploy_at: string | null;
  last_deploy_sha: string | null;
  active_alerts: number;
  alert_summary: string;
  source: string;
  checked_at: string;
}

export interface CollectorResult {
  slug: string;
  payload: HealthSnapshotPayload;
  posted: boolean;
  error?: string;
}

export type ExecCommandFn = (cmd: string, args: string[], timeoutMs: number) => Promise<string>;

export interface CollectorOptions {
  apiUrl: string;
  token?: string;
  neonApiKey?: string;
  dryRun?: boolean;
  companyFilter?: string;
  skipHttp?: boolean;
  skipGh?: boolean;
  timeoutMs?: number;
  companies?: CollectorCompanyTarget[];
  fetchImpl?: typeof fetch;
  execImpl?: ExecCommandFn;
}

function seedTargets(): CollectorCompanyTarget[] {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync(new URL("../migrations/0006_enterprise_sot.sql", import.meta.url), "utf8"));
    return db.prepare("SELECT * FROM enterprise_companies ORDER BY display_order").all() as unknown as CollectorCompanyTarget[];
  } finally {
    db.close();
  }
}

export function defaultExecCommand(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || err.message));
        return;
      }
      resolve(String(stdout));
    });
  });
}

export async function probeHttpHealth(
  target: CollectorCompanyTarget,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{
  uptime_status: EnterpriseUptimeStatus;
  http_status: number | null;
  latency_ms: number | null;
  alert?: string;
}> {
  const primaryUrl = target.health_url || (target.domain ? `https://${target.domain}/` : null);
  if (!primaryUrl) {
    return { uptime_status: "unknown", http_status: null, latency_ms: null };
  }

  const urlsToTry = [primaryUrl];
  if (target.domain && primaryUrl.endsWith("/health")) {
    urlsToTry.push(`https://${target.domain}/`);
  }

  let lastStatus: number | null = null;
  let lastLatency: number | null = null;
  let lastError: string | undefined;

  for (let i = 0; i < urlsToTry.length; i += 1) {
    const url = urlsToTry[i];
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: { "user-agent": "snxwboard-enterprise-collector/1.0" },
      });
      const latency = Math.max(0, Date.now() - started);
      await response.body?.cancel();
      lastStatus = response.status;
      lastLatency = latency;

      if (response.status === 404 && i < urlsToTry.length - 1) {
        continue;
      }

      if (response.status >= 200 && response.status < 400) {
        if (latency > 3000) {
          return {
            uptime_status: "degraded",
            http_status: response.status,
            latency_ms: latency,
            alert: `High latency (${latency}ms) on ${url}`,
          };
        }
        return { uptime_status: "up", http_status: response.status, latency_ms: latency };
      }

      if (response.status >= 500) {
        return {
          uptime_status: "down",
          http_status: response.status,
          latency_ms: latency,
          alert: `HTTP ${response.status} from ${url}`,
        };
      }

      return {
        uptime_status: "degraded",
        http_status: response.status,
        latency_ms: latency,
        alert: `HTTP ${response.status} from ${url}`,
      };
    } catch (err) {
      lastLatency = Math.max(0, Date.now() - started);
      lastError = err instanceof Error ? err.message : String(err);
      break;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    uptime_status: "down",
    http_status: lastStatus,
    latency_ms: lastLatency,
    alert: lastError ? `HTTP probe failed: ${lastError}` : "HTTP probe failed",
  };
}

export async function probeGithubRepo(
  repo: string | null,
  execImpl: ExecCommandFn,
  timeoutMs: number,
): Promise<{
  ci_status: EnterpriseCiStatus;
  open_prs: number;
  last_deploy_at: string | null;
  last_deploy_sha: string | null;
  alert?: string;
}> {
  if (!repo) {
    return { ci_status: "unknown", open_prs: 0, last_deploy_at: null, last_deploy_sha: null };
  }

  let openPrs = 0;
  let ciStatus: EnterpriseCiStatus = "unknown";
  let lastDeployAt: string | null = null;
  let lastDeploySha: string | null = null;
  let alert: string | undefined;

  try {
    const prOut = await execImpl(
      "gh",
      ["pr", "list", "--repo", repo, "--state", "open", "--limit", "100", "--json", "number"],
      timeoutMs,
    );
    const parsedPrs = JSON.parse(prOut) as unknown[];
    if (Array.isArray(parsedPrs)) openPrs = parsedPrs.length;
  } catch {
    alert = "Unable to read open PRs";
  }

  try {
    const runOut = await execImpl(
      "gh",
      [
        "run",
        "list",
        "--repo",
        repo,
        "--limit",
        "30",
        "--json",
        "workflowName,status,conclusion,headSha,updatedAt",
      ],
      timeoutMs,
    );
    const runs = JSON.parse(runOut) as Array<{
      workflowName?: string;
      status?: string;
      conclusion?: string | null;
      headSha?: string;
      updatedAt?: string;
    }>;
    if (Array.isArray(runs) && runs.length > 0) {
      const deployment = runs.find((run) => /deploy/i.test(run.workflowName ?? "") &&
        !/preview|staging|snxwbox/i.test(run.workflowName ?? "") && run.conclusion === "success");
      lastDeployAt = deployment?.updatedAt ?? null;
      lastDeploySha = deployment?.headSha?.slice(0, 12) ?? null;
      const latest = runs.find((run) => !run.workflowName ||
        (/\b(ci|tests?|build)\b/i.test(run.workflowName) && !/deploy/i.test(run.workflowName)));
      if (latest?.status === "in_progress" || latest?.status === "queued") {
        ciStatus = "running";
      } else if (latest?.conclusion === "success") {
        ciStatus = "passing";
      } else if (
        latest?.conclusion === "failure" ||
        latest?.conclusion === "timed_out" ||
        latest?.conclusion === "cancelled"
      ) {
        ciStatus = "failing";
        alert = `Latest CI run ${latest.conclusion} on ${repo}`;
      }
    }
  } catch {
    alert = "Unable to read GitHub Actions";
  }

  return { ci_status: ciStatus, open_prs: openPrs, last_deploy_at: lastDeployAt, last_deploy_sha: lastDeploySha, alert };
}

export async function probeNeonSizeMb(
  neonProjectId: string | null,
  neonApiKey: string | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<number | null> {
  if (!neonProjectId || !neonApiKey) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(
      `https://console.neon.tech/api/v2/projects/${encodeURIComponent(neonProjectId)}`,
      {
        headers: {
          authorization: `Bearer ${neonApiKey}`,
          accept: "application/json",
        },
        signal: controller.signal,
      },
    );
    if (!response.ok) return null;
    const data = (await response.json()) as {
      project?: { synthetic_storage_size?: number };
    };
    const bytes = data.project?.synthetic_storage_size;
    if (typeof bytes !== "number" || !Number.isFinite(bytes)) return null;
    return Math.round((bytes / (1024 * 1024)) * 100) / 100;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function collectCompanySnapshot(
  target: CollectorCompanyTarget,
  options: {
    neonApiKey?: string;
    skipHttp?: boolean;
    skipGh?: boolean;
    timeoutMs: number;
    fetchImpl: typeof fetch;
    execImpl: ExecCommandFn;
  },
): Promise<HealthSnapshotPayload> {
  const [httpRes, ghRes, neonMb] = await Promise.all([
    options.skipHttp
      ? Promise.resolve({ alert: undefined, uptime_status: "unknown" as const, http_status: null, latency_ms: null })
      : probeHttpHealth(target, options.fetchImpl, options.timeoutMs),
    options.skipGh
      ? Promise.resolve({
          alert: undefined,
          ci_status: "unknown" as const,
          open_prs: 0,
          last_deploy_at: null,
          last_deploy_sha: null,
        })
      : probeGithubRepo(target.repo, options.execImpl, options.timeoutMs),
    probeNeonSizeMb(target.neon_project_id, options.neonApiKey, options.fetchImpl, options.timeoutMs),
  ]);

  const alerts: string[] = [];
  if (httpRes.alert) alerts.push(httpRes.alert);
  if (ghRes.alert) alerts.push(ghRes.alert);

  return {
    uptime_status: httpRes.uptime_status,
    http_status: httpRes.http_status,
    latency_ms: httpRes.latency_ms,
    neon_db_size_mb: neonMb,
    ci_status: ghRes.ci_status,
    open_prs: ghRes.open_prs,
    last_deploy_at: ghRes.last_deploy_at,
    last_deploy_sha: ghRes.last_deploy_sha,
    active_alerts: alerts.length,
    alert_summary: alerts.join("; ").slice(0, 1000),
    source: "collector",
    checked_at: new Date().toISOString(),
  };
}

export async function runCollector(options: CollectorOptions): Promise<{
  dry_run: boolean;
  total: number;
  posted: number;
  failed: number;
  results: CollectorResult[];
}> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const execImpl = options.execImpl ?? defaultExecCommand;
  const timeoutMs = options.timeoutMs ?? 8000;
  const apiUrl = options.apiUrl.replace(/\/+$/, "");
  const dryRun = Boolean(options.dryRun);

  if (!dryRun && !options.token) throw new Error("SNXWBOARD_TOKEN is required");
  let targets = options.companies;
  if (!targets) {
    if (options.token) {
      const res = await fetchImpl(`${apiUrl}/v1/enterprise/overview`, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          authorization: `Bearer ${options.token}`,
          accept: "application/json",
        },
      });
      if (!res.ok) {
        throw new Error(`Failed to fetch enterprise overview (${res.status})`);
      }
      const data = (await res.json()) as { companies?: EnterpriseMasterRow[] };
      targets = (data.companies ?? []).map((c) => ({
        slug: c.slug,
        name: c.name,
        domain: c.domain,
        repo: c.repo,
        health_url: c.health_url,
        neon_project_id: c.neon_project_id,
      }));
    } else {
      targets = seedTargets();
    }
  }

  if (options.companyFilter) {
    const want = options.companyFilter.trim().toLowerCase();
    targets = targets.filter((t) => t.slug.toLowerCase() === want);
  }

  if (!targets.length) throw new Error("No matching enterprise companies");
  const results: CollectorResult[] = [];
  let posted = 0;
  let failed = 0;

  for (const target of targets) {
    const payload = await collectCompanySnapshot(target, {
      neonApiKey: options.neonApiKey,
      skipHttp: options.skipHttp,
      skipGh: options.skipGh,
      timeoutMs,
      fetchImpl,
      execImpl,
    });

    if (dryRun) {
      results.push({ slug: target.slug, payload, posted: false });
      continue;
    }

    try {
      const postRes = await fetchImpl(
        `${apiUrl}/v1/enterprise/companies/${encodeURIComponent(target.slug)}/health`,
        {
          method: "POST",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            authorization: `Bearer ${options.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        },
      );
      if (!postRes.ok) {
        failed += 1;
        results.push({
          slug: target.slug,
          payload,
          posted: false,
          error: `HTTP ${postRes.status}: ${await postRes.text()}`,
        });
      } else {
        posted += 1;
        results.push({ slug: target.slug, payload, posted: true });
      }
    } catch (err) {
      failed += 1;
      results.push({
        slug: target.slug,
        payload,
        posted: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    dry_run: dryRun,
    total: results.length,
    posted,
    failed,
    results,
  };
}

function parseCliArgs(argv: string[]): {
  dryRun: boolean;
  company?: string;
  skipHttp: boolean;
  skipGh: boolean;
  timeoutMs: number;
} {
  let dryRun = false;
  let company: string | undefined;
  let skipHttp = false;
  let skipGh = false;
  let timeoutMs = 8000;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--skip-http") skipHttp = true;
    else if (arg === "--skip-gh") skipGh = true;
    else if (arg === "--company" && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      company = argv[i + 1];
      i += 1;
    } else if (arg === "--timeout-ms" && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      timeoutMs = Math.max(1000, Number(argv[i + 1]) || 8000);
      i += 1;
    } else throw new Error("Invalid collector option");
  }
  return { dryRun, company, skipHttp, skipGh, timeoutMs };
}

const isDirectRun =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith("enterprise_collector.ts");

if (isDirectRun) {
  const cli = parseCliArgs(process.argv.slice(2));
  const summary = await runCollector({
    apiUrl: process.env.SNXWBOARD_API_URL || "https://api.snxwboard.app",
    token: process.env.SNXWBOARD_TOKEN,
    neonApiKey: process.env.NEON_API_KEY,
    dryRun: cli.dryRun,
    companyFilter: cli.company,
    skipHttp: cli.skipHttp,
    skipGh: cli.skipGh,
    timeoutMs: cli.timeoutMs,
  });
  const { results, ...counts } = summary;
  console.log(JSON.stringify(cli.dryRun ? { ...counts, results } : counts, null, 2));
  if (summary.failed > 0) process.exit(1);
}
