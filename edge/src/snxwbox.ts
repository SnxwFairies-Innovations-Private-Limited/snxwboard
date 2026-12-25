import type { Context } from "hono";
import type { D1PreparedStatement, R2Bucket } from "@cloudflare/workers-types";
import type { AppEnv, Env } from "./types";
import { constantTimeEqual, sha256Hex } from "./auth";
import { jsonError } from "./http";

export const SNXWBOX_R2_PREFIX = "snxwboard/";
export const SNXWBOX_OWNER_HANDLE = "@snxwbox-owner";
export const SNXWBOX_RESET_PATH = "/api/internal/snxwbox/reset";
export const SNXWBOX_HEADERS: Readonly<Record<string, string>> = {
  "x-robots-tag": "noindex, nofollow, noarchive",
  "x-snxwbox-env": "staging",
};

export const SNXWBOX_TABLES = [
  "identity_sessions",
  "identity_invites",
  "company_health_snapshots",
  "company_work_items",
  "company_facts_decisions",
  "company_kpis",
  "enterprise_companies",
  "company_task_updates",
  "company_tasks",
  "task_people",
  "companies",
  "card_dependencies",
  "sandbox_runs",
  "work_logs",
  "notes",
  "messages",
  "schedules",
  "templates",
  "standards",
  "ops_digests",
  "ops_events",
  "audit_events",
  "repo_ship_status",
  "cards",
  "projects",
  "identities",
] as const;

const LIVE_KEY_RE = /^(rzp_live_|sk_live_|rk_live_)/;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export function isSnxwboxStaging(env: Env): boolean {
  return env.SNXWBOX_ENV === "staging";
}

function isStagingUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && /^snxwbox(-api)?\./.test(url.hostname);
  } catch {
    return false;
  }
}

export function assertSnxwboxIsolation(env: Env): void {
  if (!isSnxwboxStaging(env)) throw new Error("SNXWBOX_ENV is not staging");
  if (env.APP_ENV !== "staging") throw new Error("APP_ENV must be staging");
  if (env.SANDBOX_MODE !== "true") throw new Error("SANDBOX_MODE must be true");
  if (!env.DB) throw new Error("DB binding is missing");
  if (!env.SNXWBOX_BUCKET) throw new Error("SNXWBOX_BUCKET binding is missing");
  if (!env.SANDBOX_CALLBACK_URL || !isStagingUrl(env.SANDBOX_CALLBACK_URL)) {
    throw new Error("SANDBOX_CALLBACK_URL must use a snxwbox host");
  }
  const origins = (env.CORS_ALLOWED_ORIGINS ?? "").split(",").map((origin) => origin.trim());
  if (!origins.every(isStagingUrl)) throw new Error("CORS_ALLOWED_ORIGINS must use snxwbox hosts");
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string" && LIVE_KEY_RE.test(value.trim())) {
      throw new Error(`${name} holds a live payment key`);
    }
  }
}

export function snxwboxIsolationError(env: Env): string | null {
  try {
    assertSnxwboxIsolation(env);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "unknown isolation failure";
  }
}

export async function verifyResetToken(provided: string, expected: string): Promise<boolean> {
  const [providedHash, expectedHash] = await Promise.all([sha256Hex(provided), sha256Hex(expected)]);
  return constantTimeEqual(providedHash, expectedHash);
}

async function clearBucketPrefix(bucket: R2Bucket): Promise<number> {
  let deleted = 0;
  for (;;) {
    const page = await bucket.list({ prefix: SNXWBOX_R2_PREFIX });
    const keys = page.objects.map((object) => object.key).filter((key) => key.startsWith(SNXWBOX_R2_PREFIX));
    if (keys.length === 0) return deleted;
    await bucket.delete(keys);
    deleted += keys.length;
    if (!page.truncated) return deleted;
  }
}

type SeedRow = Record<string, string | number | null>;

export function snxwboxSeed(now: Date): Record<string, SeedRow[]> {
  const at = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();
  const day = (offsetMs: number) => at(offsetMs).slice(0, 10);
  const stamps = (createdHoursAgo: number, updatedHoursAgo = createdHoursAgo) => ({
    created_at: at(-createdHoursAgo * HOUR_MS),
    updated_at: at(-updatedHoursAgo * HOUR_MS),
  });
  const owner = SNXWBOX_OWNER_HANDLE;
  const builder = "@snxwbox-builder";
  const reviewer = "@snxwbox-reviewer";
  const identity = (handle: string, name: string, role: string): SeedRow => ({
    id: `idn_${handle.slice(1).replace("-", "_")}`,
    handle,
    email: `${handle.slice(9)}@snxwbox.invalid`,
    display_name: `[SNXWBOX] ${name}`,
    role,
    ...stamps(72),
  });
  const card = (
    id: string,
    title: string,
    description: string,
    status: string,
    project: string,
    priority: string,
    labels: string[],
    hoursAgo: number,
    extra: SeedRow = {},
  ): SeedRow => ({
    id: `card_snxwbox_${id}`,
    title: `[SNXWBOX] ${title}`,
    description,
    status,
    assignee: builder,
    lease_agent: null,
    lease_expires_at: null,
    revision_token: `rev_snxwbox_${id}`,
    created_by: owner,
    project_id: `prj_snxwbox_${project}`,
    priority,
    labels: JSON.stringify(labels),
    due_date: null,
    estimated_minutes: 60,
    ...stamps(48, hoursAgo),
    ...extra,
  });

  const companyTask = (id: string, title: string, dueInDays: number | null, extra: SeedRow = {}): SeedRow => {
    const due = dueInDays === null ? null : day(dueInDays * DAY_MS);
    return {
      id: `task_snxwbox_${id}`,
      title: `[SNXWBOX] ${title}`,
      company_id: "co_snxwbox_store",
      category: "Compliance",
      owner: "Asha",
      stage: "todo",
      priority: "normal",
      due_date: due,
      due_day: due ? Number(due.slice(8)) : null,
      repeat_rule: "none",
      steps: "[]",
      created_by: owner,
      ...stamps(40, 5),
      ...extra,
    };
  };

  return {
    enterprise_companies: [
      { slug: "store.example", name: "[SNXWBOX] Demo Store", ...stamps(72) },
      { slug: "service.example", name: "[SNXWBOX] Demo Service", ...stamps(71) },
    ],
    companies: [
      { id: "co_snxwbox_store", name: "[SNXWBOX] Demo Store", full_name: "Demo Store Example Pvt. Ltd.", created_by: owner, ...stamps(72) },
      { id: "co_snxwbox_service", name: "[SNXWBOX] Demo Service", full_name: "Demo Service Example LLP", created_by: owner, ...stamps(71) },
    ],
    task_people: ["Asha", "Bharat", "Riya"].map((name) => ({ name, created_by: owner, created_at: at(-72 * HOUR_MS) })),
    company_tasks: [
      companyTask("overdue", "Reply to the test notice", -3, { category: "Notice", priority: "high" }),
      companyTask("monthly", "GSTR-3B (monthly)", 4, {
        repeat_rule: "monthly",
        steps: JSON.stringify([{ text: "Match the invoices", done: true }, { text: "File the return", done: false }]),
      }),
      companyTask("blocked", "Open the demo bank account", null, {
        company_id: "co_snxwbox_service",
        category: "Banking",
        owner: "Bharat",
        stage: "blocked",
        last_update: "Waiting for the test documents",
        last_update_by: builder,
        last_update_at: at(-5 * HOUR_MS),
      }),
      companyTask("review", "Approve the leave policy", 12, { company_id: null, category: "HR", owner: "Riya", stage: "review" }),
      companyTask("test", "Test the new checkout", 2, {
        kind: "test",
        link: "https://example.com/checkout",
        category: "Digital",
        owner: "Bharat",
        steps: JSON.stringify([{ text: "Add an item to the cart", done: false }, { text: "Pay with UPI in test mode", done: false }]),
      }),
      companyTask("done", "Renew the demo domain", -10, { category: "Digital", stage: "done", done_at: at(-30 * HOUR_MS) }),
    ],
    company_task_updates: [
      {
        id: "upd_snxwbox_blocked",
        task_id: "task_snxwbox_blocked",
        actor: builder,
        body: "Waiting for the test documents",
        created_at: at(-5 * HOUR_MS),
      },
    ],
    identities: [
      identity(owner, "Asha Owner", "owner"),
      identity(builder, "Bharat Builder", "builder"),
      identity(reviewer, "Riya Reviewer", "builder"),
      identity("@snxwbox-observer", "Om Observer", "observer"),
    ],
    projects: [
      {
        id: "prj_snxwbox_checkout",
        slug: "snxwbox-checkout",
        name: "[SNXWBOX] Checkout revamp",
        repo: "snxwbox-demo/checkout",
        description: "Shorter checkout for a made-up store.",
        status: "active",
        color: "#3D6BFF",
        target_date: day(14 * DAY_MS),
        created_by: owner,
        ...stamps(72, 6),
      },
      {
        id: "prj_snxwbox_field_app",
        slug: "snxwbox-field-app",
        name: "[SNXWBOX] Field service app",
        repo: "snxwbox-demo/field-app",
        description: "Offline job sheets for a made-up service team.",
        status: "active",
        color: "#059669",
        target_date: day(30 * DAY_MS),
        created_by: owner,
        ...stamps(70, 9),
      },
    ],
    cards: [
      card("triage", "Refund email shows the wrong currency", "Reported by a test shopper.", "triage", "checkout", "medium", ["bug"], 5, { assignee: null }),
      card("ready", "Add UPI as a saved payment method", "Test mode only.", "ready", "checkout", "high", ["feature"], 8, { due_date: day(3 * DAY_MS) }),
      card("running", "Sync job sheets when back online", "Queue edits and replay them in order.", "running", "field_app", "high", ["offline"], 1, {
        lease_agent: builder,
        lease_expires_at: at(DAY_MS),
      }),
      card("blocked", "Release the saved payment screen", "Waits for the UPI card.", "blocked", "checkout", "medium", ["release"], 7),
      card("review", "Compress job photos before upload", "Cuts a 4 MB photo to about 400 KB.", "review", "field_app", "urgent", ["performance"], 2),
      card("done", "Move the coupon field below the total", "Shipped to the demo store.", "done", "checkout", "low", ["ux"], 4),
    ],
    card_dependencies: [
      {
        blocker_id: "card_snxwbox_ready",
        blocked_id: "card_snxwbox_blocked",
        created_by: owner,
        created_at: at(-7 * HOUR_MS),
      },
    ],
    notes: [
      {
        id: "note_snxwbox_checkout",
        project_id: "prj_snxwbox_checkout",
        card_id: "card_snxwbox_ready",
        title: "[SNXWBOX] Checkout interview notes",
        body: "Three test shoppers looked for UPI before cards.",
        tags: JSON.stringify(["research"]),
        pinned: 1,
        created_by: owner,
        ...stamps(30, 10),
      },
      {
        id: "note_snxwbox_offline",
        project_id: "prj_snxwbox_field_app",
        card_id: "card_snxwbox_running",
        title: "[SNXWBOX] Offline sync rules",
        body: "The last saved edit wins. Deleted sheets stay deleted.",
        tags: JSON.stringify(["design"]),
        pinned: 0,
        created_by: builder,
        ...stamps(26, 12),
      },
    ],
    standards: [
      {
        id: "std_snxwbox_tests",
        title: "[SNXWBOX] Every fix ships with a test",
        body: "Add a test that fails without the fix.",
        tags: JSON.stringify(["quality"]),
        status: "active",
        created_by: owner,
        ...stamps(60, 20),
      },
      {
        id: "std_snxwbox_payments",
        title: "[SNXWBOX] Payments stay in test mode",
        body: "Staging never holds a live payment key.",
        tags: JSON.stringify(["security"]),
        status: "active",
        created_by: owner,
        ...stamps(58, 22),
      },
    ],
    templates: [
      {
        id: "tpl_snxwbox_bug",
        name: "[SNXWBOX] Bug fix",
        description: "Reproduce, fix and test.",
        default_status: "triage",
        default_priority: "high",
        default_labels: JSON.stringify(["bug"]),
        checklist_json: JSON.stringify(["Reproduce it", "Add a failing test", "Fix it"]),
        created_by: owner,
        ...stamps(60),
      },
      {
        id: "tpl_snxwbox_feature",
        name: "[SNXWBOX] Small feature",
        description: "One change that can ship alone.",
        default_status: "ready",
        default_priority: "medium",
        default_labels: JSON.stringify(["feature"]),
        checklist_json: JSON.stringify(["Agree the scope", "Build it", "Check it on a phone"]),
        created_by: owner,
        ...stamps(60),
      },
    ],
    work_logs: [
      {
        id: "log_snxwbox_running",
        card_id: "card_snxwbox_running",
        project_id: "prj_snxwbox_field_app",
        actor: builder,
        started_at: at(-3 * HOUR_MS),
        ended_at: at(-1.5 * HOUR_MS),
        duration_sec: 5400,
        note: "[SNXWBOX] Built the edit queue",
        created_at: at(-1.5 * HOUR_MS),
      },
      {
        id: "log_snxwbox_review",
        card_id: "card_snxwbox_review",
        project_id: "prj_snxwbox_field_app",
        actor: reviewer,
        started_at: at(-2 * HOUR_MS),
        ended_at: at(-1.5 * HOUR_MS),
        duration_sec: 1800,
        note: "[SNXWBOX] Checked photo quality",
        created_at: at(-1.5 * HOUR_MS),
      },
    ],
    ops_events: [
      {
        id: "ops_snxwbox_merged",
        type: "merged",
        source: "snxwbox",
        payload: JSON.stringify({ kind: "merged", repo: "snxwbox-demo/checkout", title: "[SNXWBOX] Coupon field moved" }),
        received_at: at(-4 * HOUR_MS),
      },
      {
        id: "ops_snxwbox_ci",
        type: "ci",
        source: "snxwbox",
        payload: JSON.stringify({ kind: "ci", repo: "snxwbox-demo/checkout", title: "[SNXWBOX] Checks passed on main" }),
        received_at: at(-3.5 * HOUR_MS),
      },
      {
        id: "ops_snxwbox_needs_you",
        type: "needs_you",
        source: "snxwbox",
        payload: JSON.stringify({
          kind: "needs_you",
          repo: "snxwbox-demo/field-app",
          title: "[SNXWBOX] Photo compression needs a decision",
          detail: "Pick the default photo quality.",
        }),
        received_at: at(-2 * HOUR_MS),
      },
    ],
    ops_digests: [
      {
        id: "dig_snxwbox_daily",
        date: day(0),
        title: "[SNXWBOX] Daily digest",
        summary: "One merge, one passing check and one decision to make.",
        items_json: JSON.stringify(["snxwbox-demo/checkout", "snxwbox-demo/field-app"]),
        source: "snxwbox",
        ...stamps(1),
      },
    ],
    repo_ship_status: [
      {
        repo: "snxwbox-demo/checkout",
        product: "[SNXWBOX] Checkout",
        deploy_target: "staging",
        last_event_at: at(-3.5 * HOUR_MS),
        last_event_type: "ci",
        last_error: null,
        open_prs: 1,
        failing_checks: 0,
        updated_at: at(-3.5 * HOUR_MS),
      },
      {
        repo: "snxwbox-demo/field-app",
        product: "[SNXWBOX] Field app",
        deploy_target: "staging",
        last_event_at: at(-2 * HOUR_MS),
        last_event_type: "needs_you",
        last_error: "[SNXWBOX] Upload test timed out",
        open_prs: 2,
        failing_checks: 1,
        updated_at: at(-2 * HOUR_MS),
      },
    ],
  };
}

function insertStmt(env: Env, table: string, row: SeedRow): D1PreparedStatement {
  const columns = Object.keys(row);
  return env.DB.prepare(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
  ).bind(...Object.values(row));
}

export async function handleSnxwboxReset(c: Context<AppEnv>): Promise<Response> {
  if (!isSnxwboxStaging(c.env)) return jsonError(c, 404, "not_found", "Route not found");

  const expected = c.env.SNXWBOX_RESET_TOKEN?.trim();
  const isolationError = snxwboxIsolationError(c.env);
  const bucket = c.env.SNXWBOX_BUCKET;
  if (isolationError || !expected || !bucket) {
    console.error("snxwbox reset unavailable", isolationError ?? "SNXWBOX_RESET_TOKEN is not set");
    return jsonError(c, 503, "snxwbox_misconfigured", "Staging reset is not configured");
  }

  const provided = c.req.header("x-snxwbox-reset-token");
  if (!provided || !(await verifyResetToken(provided, expected))) {
    return jsonError(c, 401, "unauthorized", "A valid reset token is required");
  }

  const r2Deleted = await clearBucketPrefix(bucket);
  const seed = snxwboxSeed(new Date());
  await c.env.DB.batch([
    ...SNXWBOX_TABLES.map((table) => c.env.DB.prepare(`DELETE FROM ${table}`)),
    ...Object.entries(seed).flatMap(([table, rows]) => rows.map((row) => insertStmt(c.env, table, row))),
  ]);

  return c.json({
    ok: true,
    env: "staging",
    cleared_tables: SNXWBOX_TABLES.length,
    r2_deleted: r2Deleted,
    seeded: Object.fromEntries(Object.entries(seed).map(([table, rows]) => [table, rows.length])),
  });
}
