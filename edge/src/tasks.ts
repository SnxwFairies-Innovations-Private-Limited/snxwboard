import type { Context } from "hono";
import type { D1PreparedStatement } from "@cloudflare/workers-types";
import type { AppEnv, CompanyRow, CompanyTaskRow, CompanyTaskUpdateRow, Env, Identity, TaskPersonRow } from "./types";
import { isPrivileged } from "./auth";
import { auditStmt, broadcast } from "./core";
import { closeIdentityStreams, revokeAccessStmts } from "./team";
import { escapeLike, isRecord, jsonError, newId, nowIso, parsePositiveInt, readJsonObject } from "./http";
import {
  COMPLIANCE_NOTE,
  COMPLIANCE_PRESETS,
  REPEAT_RULES,
  addDays,
  isIsoDate,
  nextDueDate,
  todayInIndia,
  type RepeatRule,
} from "./recurrence";

export const TASK_STAGES = ["todo", "doing", "blocked", "review", "done"] as const;
export const TASK_PRIORITIES = ["high", "normal", "low"] as const;
export const TASK_KINDS = ["work", "test"] as const;
export const TASK_CATEGORIES = [
  "Notice",
  "Registration",
  "Banking",
  "Compliance",
  "Digital",
  "Marketing",
  "HR",
  "Documents",
  "CEO task",
  "Other",
] as const;

const STAGE_LABELS: Record<CompanyTaskRow["stage"], string> = {
  todo: "To do",
  doing: "In progress",
  blocked: "Blocked",
  review: "CEO review",
  done: "Done",
};

const MAX_IMPORT_BYTES = 1_500_000;
const MAX_OPEN_TASKS = 2000;
const MAX_DONE_TASKS = 500;
const ID_RE = /^[\w.~:-]{1,120}$/;

export class TaskError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 429,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "TaskError";
  }
}

interface TaskStep {
  text: string;
  done: boolean;
}

type EditableTask = Pick<
  CompanyTaskRow,
  | "title"
  | "company_id"
  | "category"
  | "kind"
  | "link"
  | "owner"
  | "stage"
  | "priority"
  | "due_date"
  | "due_day"
  | "repeat_rule"
  | "note"
  | "proof"
  | "steps"
>;

const invalid = (code: string, message: string) => new TaskError(400, code, message);

const OWN_TASK_FIELDS = new Set(["stage", "steps", "proof"]);

export function requireWriter(identity: Identity): void {
  if (identity.role === "observer") throw new TaskError(403, "forbidden", "Observer identities are read-only");
}

function requireManager(identity: Identity): void {
  requireWriter(identity);
  if (identity.board_view === "mine") {
    throw new TaskError(403, "forbidden", "Your board view only covers work on your own tasks");
  }
}

function textField(value: unknown, name: string, max: number): string {
  if (value === null) return "";
  if (typeof value !== "string") throw invalid(`invalid_${name}`, `${name} must be text`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw invalid(`invalid_${name}`, `${name} must be ${max} characters or fewer`);
  return trimmed;
}

export function requiredText(value: unknown, name: string, max: number): string {
  const text = value === undefined ? "" : textField(value, name, max);
  if (!text) throw invalid(`invalid_${name}`, `${name} is required`);
  return text;
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw invalid(`invalid_${name}`, `${name} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function parseSteps(value: unknown): TaskStep[] {
  if (!Array.isArray(value) || value.length > 50) {
    throw invalid("invalid_steps", "steps must be a list of up to 50 items");
  }
  return value.map((step) => {
    if (!isRecord(step)) throw invalid("invalid_steps", "each step needs text and done");
    return { text: requiredText(step.text, "step", 200), done: step.done === true };
  });
}

function dueDay(due: string | null): number | null {
  return due ? Number(due.slice(8)) : null;
}

function parseTaskFields(body: Record<string, unknown>): Partial<EditableTask> {
  const out: Partial<EditableTask> = {};
  if (body.title !== undefined) out.title = requiredText(body.title, "title", 200);
  if (body.company_id !== undefined) out.company_id = textField(body.company_id, "company_id", 120) || null;
  if (body.category !== undefined) out.category = oneOf(body.category, TASK_CATEGORIES, "category");
  if (body.kind !== undefined) out.kind = oneOf(body.kind, TASK_KINDS, "kind");
  if (body.link !== undefined) {
    out.link = textField(body.link, "link", 500);
    if (out.link && !/^https?:\/\/[^\s]+$/i.test(out.link)) {
      throw invalid("invalid_link", "link must start with https:// or http://");
    }
  }
  if (body.owner !== undefined) out.owner = textField(body.owner, "owner", 40) || null;
  if (body.stage !== undefined) out.stage = oneOf(body.stage, TASK_STAGES, "stage");
  if (body.priority !== undefined) out.priority = oneOf(body.priority, TASK_PRIORITIES, "priority");
  if (body.repeat_rule !== undefined) out.repeat_rule = oneOf(body.repeat_rule, REPEAT_RULES, "repeat_rule");
  if (body.note !== undefined) out.note = textField(body.note, "note", 3000);
  if (body.proof !== undefined) out.proof = textField(body.proof, "proof", 500);
  if (body.steps !== undefined) out.steps = JSON.stringify(parseSteps(body.steps));
  if (body.due_date !== undefined) {
    const due = textField(body.due_date, "due_date", 10) || null;
    if (due && !isIsoDate(due)) throw invalid("invalid_due_date", "due_date must be a real date in YYYY-MM-DD format");
    out.due_date = due;
    out.due_day = dueDay(due);
  }
  return out;
}

function presentTask(row: CompanyTaskRow) {
  const { deleted_at: _deleted, ...task } = row;
  let steps: unknown = [];
  try {
    steps = JSON.parse(row.steps);
  } catch {
    steps = [];
  }
  return { ...task, steps: Array.isArray(steps) ? steps : [] };
}

async function assertCompany(
  env: Env,
  companyId: string | null | undefined,
  workspaceId: string,
): Promise<void> {
  if (!companyId) return;
  const found = await env.DB.prepare(
    "SELECT id FROM companies WHERE id = ? AND workspace_id = ?",
  )
    .bind(companyId, workspaceId)
    .first();
  if (!found) throw invalid("invalid_company_id", "company_id does not match a company");
}

async function getTask(env: Env, identity: Identity, id: string): Promise<CompanyTaskRow> {
  const row = await env.DB.prepare(
    "SELECT * FROM company_tasks WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL",
  )
    .bind(id, identity.workspace_id)
    .first<CompanyTaskRow>();
  const hidden = identity.board_view === "mine" && (!identity.person || row?.owner !== identity.person);
  if (!row || hidden) throw new TaskError(404, "not_found", "Task not found");
  return row;
}

function notify(env: Env, workspaceId: string): Promise<void> {
  return broadcast(env, "company_tasks", {}, workspaceId);
}

function updateStmt(
  env: Env,
  taskId: string,
  actor: string,
  body: string,
  now: string,
  workspaceId: string,
): D1PreparedStatement {
  return env.DB.prepare(
    "INSERT INTO company_task_updates (id, workspace_id, task_id, actor, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(newId("upd"), workspaceId, taskId, actor, body, now);
}

function insertTaskStmt(
  env: Env,
  id: string,
  task: EditableTask,
  actor: string,
  now: string,
  workspaceId: string,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO company_tasks
       (id, workspace_id, title, company_id, category, kind, link, owner, stage, priority, due_date, due_day, repeat_rule, note, proof, steps,
        done_at, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title, company_id = excluded.company_id, category = excluded.category,
       kind = excluded.kind, link = excluded.link,
       owner = excluded.owner, stage = excluded.stage, priority = excluded.priority,
       due_date = excluded.due_date, due_day = excluded.due_day, repeat_rule = excluded.repeat_rule,
       note = excluded.note, proof = excluded.proof, steps = excluded.steps,
       last_update = NULL, last_update_by = NULL, last_update_at = NULL, done_at = excluded.done_at,
       created_by = excluded.created_by, created_at = excluded.created_at, updated_at = excluded.updated_at,
       deleted_at = NULL
     WHERE company_tasks.deleted_at IS NOT NULL AND company_tasks.workspace_id = excluded.workspace_id
     RETURNING *`,
  ).bind(
    id,
    workspaceId,
    task.title,
    task.company_id,
    task.category,
    task.kind,
    task.link,
    task.owner,
    task.stage,
    task.priority,
    task.due_date,
    task.due_day,
    task.repeat_rule,
    task.note,
    task.proof,
    task.steps,
    task.stage === "done" ? now : null,
    actor,
    now,
    now,
  );
}

function nextOccurrence(task: Pick<CompanyTaskRow, "id" | "due_date" | "due_day" | "repeat_rule">) {
  if (!task.due_date) return null;
  const due = nextDueDate(task.due_date, task.repeat_rule as RepeatRule, task.due_day);
  if (!due) return null;
  const id = `${task.id.split("~")[0]}~${due}`;
  return { due, id: id === task.id ? `${id}~2` : id };
}

export async function listCompanies(env: Env, workspaceId = "workspace"): Promise<CompanyRow[]> {
  const rows = await env.DB.prepare(
    "SELECT * FROM companies WHERE workspace_id = ? ORDER BY created_at, name",
  )
    .bind(workspaceId)
    .all<CompanyRow>();
  return rows.results ?? [];
}

async function loadBoard(env: Env, identity: Identity) {
  const mine = identity.board_view === "mine";
  const scope = mine ? "AND owner = ?" : "";
  const scopeBinds = mine ? [identity.person ?? ""] : [];
  const ws = identity.workspace_id;
  const [open, done, companies, people] = await Promise.all([
    env.DB.prepare(
      `SELECT * FROM company_tasks WHERE workspace_id = ? AND deleted_at IS NULL AND stage <> 'done' ${scope}
        ORDER BY COALESCE(due_date, '9999'), created_at LIMIT ?`,
    ).bind(ws, ...scopeBinds, MAX_OPEN_TASKS).all<CompanyTaskRow>(),
    env.DB.prepare(
      `SELECT * FROM company_tasks WHERE workspace_id = ? AND deleted_at IS NULL AND stage = 'done' ${scope}
        ORDER BY done_at DESC LIMIT ?`,
    ).bind(ws, ...scopeBinds, MAX_DONE_TASKS).all<CompanyTaskRow>(),
    listCompanies(env, ws),
    env.DB.prepare("SELECT * FROM task_people WHERE workspace_id = ? ORDER BY created_at, name")
      .bind(ws)
      .all<TaskPersonRow>(),
  ]);
  const tasks = [...(open.results ?? []), ...(done.results ?? [])].map(presentTask);
  const names = (people.results ?? []).map((person) => person.name);
  if (!mine) return { tasks, companies, people: names };
  const companyIds = new Set(tasks.map((task) => task.company_id));
  return {
    tasks,
    companies: companies.filter((company) => companyIds.has(company.id)),
    people: names.filter((name) => name === identity.person),
  };
}

export async function createCompanyTask(env: Env, identity: Identity, body: Record<string, unknown>) {
  requireManager(identity);
  const task: EditableTask = {
    title: requiredText(body.title, "title", 200),
    company_id: null,
    category: "Other",
    kind: "work",
    link: "",
    owner: null,
    stage: "todo",
    priority: "normal",
    due_date: null,
    due_day: null,
    repeat_rule: "none",
    note: "",
    proof: "",
    steps: "[]",
    ...parseTaskFields(body),
  };
  await assertCompany(env, task.company_id, identity.workspace_id);
  const id = newId("task");
  const now = nowIso();
  const results = await env.DB.batch<CompanyTaskRow>([
    insertTaskStmt(env, id, task, identity.handle, now, identity.workspace_id),
    auditStmt(env.DB, {
      actor: identity.handle,
      action: "company_task.create",
      subject: id,
      workspace_id: identity.workspace_id,
    }),
  ]);
  await notify(env, identity.workspace_id);
  return { task: presentTask(results[0].results[0]) };
}

export async function updateCompanyTask(env: Env, identity: Identity, id: string, body: Record<string, unknown>) {
  requireWriter(identity);
  const current = await getTask(env, identity, id);
  const patch = parseTaskFields(body);
  const fields = Object.entries(patch);
  if (identity.board_view === "mine" && fields.some(([name]) => !OWN_TASK_FIELDS.has(name))) requireManager(identity);
  const posted = body.update === undefined ? null : requiredText(body.update, "update", 1000);
  if (fields.length === 0 && posted === null) throw invalid("no_changes", "No supported fields provided");
  await assertCompany(env, patch.company_id, identity.workspace_id);

  const now = nowIso();
  const stageChanged = patch.stage !== undefined && patch.stage !== current.stage;
  const sets = fields.map(([name]) => `${name} = ?`);
  const binds: unknown[] = fields.map(([, value]) => value);
  if (stageChanged) {
    sets.push("done_at = ?");
    binds.push(patch.stage === "done" ? now : null);
  }
  if (posted !== null) {
    sets.push("last_update = ?", "last_update_by = ?", "last_update_at = ?");
    binds.push(posted.slice(0, 160), identity.handle, now);
  }

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE company_tasks SET ${sets.join(", ")}, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL RETURNING *`,
    ).bind(...binds, now, id, identity.workspace_id),
    auditStmt(env.DB, {
      actor: identity.handle,
      action: "company_task.update",
      subject: id,
      detail: { fields: fields.map(([name]) => name) },
      workspace_id: identity.workspace_id,
    }),
  ];
  if (stageChanged) {
    const line = `Stage: ${STAGE_LABELS[current.stage]} → ${STAGE_LABELS[patch.stage!]}`;
    statements.push(updateStmt(env, id, identity.handle, line, now, identity.workspace_id));
  }
  if (patch.owner !== undefined && patch.owner !== current.owner) {
    statements.push(
      updateStmt(env, id, identity.handle, `Assigned to: ${patch.owner ?? "Unassigned"}`, now, identity.workspace_id),
    );
  }
  if (posted !== null) statements.push(updateStmt(env, id, identity.handle, posted, now, identity.workspace_id));

  const merged: CompanyTaskRow = { ...current, ...patch };
  const completing = stageChanged && patch.stage === "done";
  const reopening = stageChanged && current.stage === "done";
  const next = completing ? nextOccurrence(merged) : null;
  const nextIndex = statements.length;
  if (next) {
    const steps = (JSON.parse(merged.steps) as TaskStep[]).map((step) => ({ text: step.text, done: false }));
    statements.push(
      insertTaskStmt(
        env,
        next.id,
        { ...merged, stage: "todo", due_date: next.due, proof: "", steps: JSON.stringify(steps) },
        identity.handle,
        now,
        identity.workspace_id,
      ),
    );
  } else if (reopening) {
    const series = `${id.split("~")[0]}~`;
    statements.push(
      env.DB.prepare(
        `UPDATE company_tasks SET deleted_at = ?, updated_at = ?
          WHERE workspace_id = ? AND substr(id, 1, ?) = ? AND id <> ? AND created_at = ?
            AND deleted_at IS NULL AND stage = 'todo' AND updated_at = created_at
        RETURNING *`,
      ).bind(now, now, identity.workspace_id, series.length, series, id, current.done_at),
    );
  }

  const results = await env.DB.batch<CompanyTaskRow>(statements);
  const updated = results[0].results[0];
  if (!updated) throw new TaskError(404, "not_found", "Task not found");
  const affected = results[nextIndex]?.results[0];
  await notify(env, identity.workspace_id);
  return {
    task: presentTask(updated),
    next_task: completing && affected ? presentTask(affected) : null,
    removed_task_id: reopening && affected ? affected.id : null,
  };
}

async function setDeleted(env: Env, identity: Identity, id: string, deleted: boolean) {
  requireManager(identity);
  const now = nowIso();
  const row = await env.DB.prepare(
    `UPDATE company_tasks SET deleted_at = ?, updated_at = ?
      WHERE id = ? AND workspace_id = ? AND deleted_at IS ${deleted ? "NULL" : "NOT NULL"} RETURNING *`,
  )
    .bind(deleted ? now : null, now, id, identity.workspace_id)
    .first<CompanyTaskRow>();
  if (!row) throw new TaskError(404, "not_found", "Task not found");
  await auditStmt(env.DB, {
    actor: identity.handle,
    action: deleted ? "company_task.delete" : "company_task.restore",
    subject: row.id,
    workspace_id: identity.workspace_id,
  }).run();
  await notify(env, identity.workspace_id);
  return row;
}

export async function addTaskUpdate(env: Env, identity: Identity, id: string, rawBody: unknown) {
  requireWriter(identity);
  const text = requiredText(rawBody, "body", 1000);
  await getTask(env, identity, id);
  const now = nowIso();
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE company_tasks SET last_update = ?, last_update_by = ?, last_update_at = ?, updated_at = ?
        WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL RETURNING *`,
    ).bind(text.slice(0, 160), identity.handle, now, now, id, identity.workspace_id),
    updateStmt(env, id, identity.handle, text, now, identity.workspace_id),
  ]);
  const task = results[0].results[0] as CompanyTaskRow | undefined;
  if (!task) throw new TaskError(404, "not_found", "Task not found");
  await notify(env, identity.workspace_id);
  return { task: presentTask(task) };
}

async function recordTestResult(env: Env, identity: Identity, id: string, body: Record<string, unknown>) {
  requireWriter(identity);
  const current = await getTask(env, identity, id);
  if (current.kind !== "test") throw new TaskError(409, "not_a_test", "This task is not a test");
  if (typeof body.passed !== "boolean") throw invalid("invalid_passed", "passed must be true or false");
  const note = body.passed && !body.note ? "" : requiredText(body.note, "note", 900);
  const update = `${body.passed ? "Test passed" : "Test failed"}${note ? `: ${note}` : ""}`;
  return updateCompanyTask(env, identity, id, { stage: body.passed ? "done" : "blocked", update });
}

async function addPresets(env: Env, identity: Identity, body: Record<string, unknown>) {
  requireManager(identity);
  const keys = Array.isArray(body.presets) ? new Set(body.presets) : new Set();
  const presets = COMPLIANCE_PRESETS.filter((preset) => keys.has(preset.key));
  if (presets.length === 0 || presets.length !== keys.size) {
    throw invalid("invalid_presets", "presets must list known compliance presets");
  }
  const { company_id: companyId = null, owner = null } = parseTaskFields({
    company_id: body.company_id ?? null,
    owner: body.owner ?? null,
  });
  await assertCompany(env, companyId, identity.workspace_id);
  const existing = await env.DB.prepare(
    "SELECT title FROM company_tasks WHERE workspace_id = ? AND deleted_at IS NULL AND stage <> 'done' AND company_id IS ?",
  )
    .bind(identity.workspace_id, companyId)
    .all<{ title: string }>();
  const taken = new Set((existing.results ?? []).map((row) => row.title));
  const wanted = presets.filter((preset) => !taken.has(preset.label));
  const today = todayInIndia();
  const now = nowIso();
  if (wanted.length > 0) {
    await env.DB.batch([
      ...wanted.map((preset) => {
        const due = preset.first(today);
        return insertTaskStmt(
          env,
          newId("task"),
          {
            title: preset.label,
            company_id: companyId,
            category: "Compliance",
            kind: "work",
            link: "",
            owner,
            stage: "todo",
            priority: "normal",
            due_date: due,
            due_day: dueDay(due),
            repeat_rule: preset.rule,
            note: COMPLIANCE_NOTE,
            proof: "",
            steps: "[]",
          },
          identity.handle,
          now,
          identity.workspace_id,
        );
      }),
      auditStmt(env.DB, {
        actor: identity.handle,
        action: "company_task.presets",
        subject: companyId,
        detail: { presets: wanted.map((preset) => preset.key) },
        workspace_id: identity.workspace_id,
      }),
    ]);
    await notify(env, identity.workspace_id);
  }
  return { added: wanted.length, skipped: presets.length - wanted.length };
}

export async function queryCompanyTasks(
  env: Env,
  args: Record<string, unknown>,
  workspaceId = "workspace",
) {
  const conditions = ["t.workspace_id = ?", "t.deleted_at IS NULL"];
  const binds: unknown[] = [workspaceId];
  if (args.stage !== undefined) {
    conditions.push("t.stage = ?");
    binds.push(oneOf(args.stage, TASK_STAGES, "stage"));
  } else if (args.include_done !== true) {
    conditions.push("t.stage <> 'done'");
  }
  if (args.company_id !== undefined) {
    conditions.push("t.company_id = ?");
    binds.push(requiredText(args.company_id, "company_id", 120));
  }
  if (args.owner !== undefined) {
    conditions.push("t.owner = ?");
    binds.push(requiredText(args.owner, "owner", 40));
  }
  if (args.due_within_days !== undefined) {
    const days = Number(args.due_within_days);
    if (!Number.isInteger(days) || days < 0 || days > 366) {
      throw invalid("invalid_due_within_days", "due_within_days must be between 0 and 366");
    }
    conditions.push("t.due_date <= ?");
    binds.push(addDays(todayInIndia(), days));
  }
  if (args.query !== undefined) {
    const like = `%${escapeLike(requiredText(args.query, "query", 200))}%`;
    conditions.push("(t.title LIKE ? ESCAPE '\\' OR t.note LIKE ? ESCAPE '\\')");
    binds.push(like, like);
  }
  const rows = await env.DB.prepare(
    `SELECT t.* FROM company_tasks t WHERE ${conditions.join(" AND ")}
      ORDER BY COALESCE(t.due_date, '9999'), t.created_at LIMIT ?`,
  )
    .bind(...binds, parsePositiveInt(args.limit, 50, 1, 200))
    .all<CompanyTaskRow>();
  return { tasks: (rows.results ?? []).map(presentTask), companies: await listCompanies(env, workspaceId) };
}

function parseTimestamp(value: unknown, fallback: string | null): string | null {
  if (typeof value !== "string") return fallback;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(Math.min(time, Date.now())).toISOString() : fallback;
}

function importList(value: unknown, name: string): Record<string, unknown>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 2000 || !value.every(isRecord)) {
    throw invalid(`invalid_${name}`, `${name} must be a list of up to 2000 records`);
  }
  return value;
}

function importId(value: unknown): string {
  if (typeof value !== "string" || !ID_RE.test(value)) throw invalid("invalid_id", "The backup has an invalid id");
  return value;
}

function selectColumns(columns: readonly string[]): string {
  return columns.map((column) => `json_extract(value, '$.${column}')`).join(", ");
}

const COMPANY_COLUMNS = ["id", "workspace_id", "name", "full_name", "created_by", "created_at", "updated_at"] as const;
const TASK_COLUMNS = [
  "id",
  "workspace_id",
  "title",
  "category",
  "kind",
  "link",
  "owner",
  "stage",
  "priority",
  "due_date",
  "due_day",
  "repeat_rule",
  "note",
  "proof",
  "steps",
  "last_update",
  "last_update_by",
  "last_update_at",
  "done_at",
  "created_by",
  "created_at",
  "updated_at",
] as const;

async function importBackup(env: Env, identity: Identity, body: Record<string, unknown>) {
  if (!isPrivileged(identity)) {
    throw new TaskError(403, "forbidden", "Only owner or admin may restore a backup");
  }
  const now = nowIso();
  const workspaceId = identity.workspace_id;
  const author = (value: unknown) => (typeof value === "string" ? value.slice(0, 80) : identity.handle);
  const companies = importList(body.companies, "companies").map((row) => ({
    id: importId(row.id),
    workspace_id: workspaceId,
    name: requiredText(row.name, "name", 60),
    full_name: textField(row.full_name ?? null, "full_name", 200) || null,
    created_by: author(row.created_by),
    created_at: parseTimestamp(row.created_at, now),
    updated_at: parseTimestamp(row.updated_at, now),
  }));
  if (body.people !== undefined && (!Array.isArray(body.people) || body.people.length > 500)) {
    throw invalid("invalid_people", "people must be a list of names");
  }
  const people = ((body.people as unknown[] | undefined) ?? []).map((name) => requiredText(name, "name", 40));
  const tasks = importList(body.tasks, "tasks").map((row) => {
    const fields = parseTaskFields({ ...row, title: row.title ?? null });
    return {
      company_id: null,
      category: "Other",
      kind: "work",
      link: "",
      owner: null,
      stage: "todo",
      priority: "normal",
      due_date: null,
      repeat_rule: "none",
      note: "",
      proof: "",
      steps: "[]",
      ...fields,
      due_day:
        Number.isInteger(row.due_day) && Number(row.due_day) >= 1 && Number(row.due_day) <= 31
          ? Number(row.due_day)
          : (fields.due_day ?? null),
      id: importId(row.id),
      workspace_id: workspaceId,
      last_update: textField(row.last_update ?? null, "last_update", 160) || null,
      last_update_by: row.last_update ? author(row.last_update_by) : null,
      last_update_at: parseTimestamp(row.last_update_at, null),
      done_at: fields.stage === "done" ? parseTimestamp(row.done_at, now) : null,
      created_by: author(row.created_by),
      created_at: parseTimestamp(row.created_at, now),
      updated_at: parseTimestamp(row.updated_at, now),
    };
  });
  const updates = importList(body.updates, "updates").map((row) => ({
    id: importId(row.id),
    task_id: importId(row.task_id),
    actor: author(row.actor),
    body: requiredText(row.body, "body", 1000),
    created_at: parseTimestamp(row.created_at, now),
  }));

  const overwrite = (columns: readonly string[]) =>
    columns.filter((column) => column !== "id" && column !== "workspace_id").map((column) => `${column} = excluded.${column}`).join(", ");
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO companies (${COMPANY_COLUMNS.join(", ")})
       SELECT ${selectColumns(COMPANY_COLUMNS)} FROM json_each(?) WHERE true
       ON CONFLICT(id) DO UPDATE SET ${overwrite(COMPANY_COLUMNS)}
       WHERE excluded.updated_at > companies.updated_at AND companies.workspace_id = excluded.workspace_id`,
    ).bind(JSON.stringify(companies)),
    env.DB.prepare(
      `INSERT INTO task_people (workspace_id, name, created_by, created_at)
       SELECT ?, value, ?, ? FROM json_each(?) WHERE true
       ON CONFLICT(workspace_id, name) DO NOTHING`,
    ).bind(workspaceId, identity.handle, now, JSON.stringify(people)),
    env.DB.prepare(
      `INSERT INTO company_tasks (${TASK_COLUMNS.join(", ")}, company_id, deleted_at)
       SELECT ${selectColumns(TASK_COLUMNS)},
              (SELECT c.id FROM companies c
                WHERE c.id = json_extract(value, '$.company_id')
                  AND c.workspace_id = json_extract(value, '$.workspace_id')), NULL
         FROM json_each(?) WHERE true
       ON CONFLICT(id) DO UPDATE SET ${overwrite([...TASK_COLUMNS, "company_id", "deleted_at"])}
       WHERE (excluded.updated_at > company_tasks.updated_at OR company_tasks.deleted_at IS NOT NULL)
         AND company_tasks.workspace_id = excluded.workspace_id`,
    ).bind(JSON.stringify(tasks)),
    env.DB.prepare(
      `INSERT INTO company_task_updates (id, workspace_id, task_id, actor, body, created_at)
       SELECT json_extract(value, '$.id'), ?, json_extract(value, '$.task_id'), json_extract(value, '$.actor'),
              json_extract(value, '$.body'), json_extract(value, '$.created_at')
         FROM json_each(?)
        WHERE EXISTS (
          SELECT 1 FROM company_tasks t
           WHERE t.id = json_extract(value, '$.task_id') AND t.workspace_id = ?
        )
       ON CONFLICT(id) DO NOTHING`,
    ).bind(workspaceId, JSON.stringify(updates), workspaceId),
    auditStmt(env.DB, {
      actor: identity.handle,
      action: "company_task.import",
      detail: { companies: companies.length, tasks: tasks.length, updates: updates.length },
      workspace_id: workspaceId,
    }),
  ]);
  await notify(env, workspaceId);
  const restoredTasks = Number(results[2].meta?.changes ?? 0);
  return {
    restored_tasks: restoredTasks,
    skipped: Math.max(0, tasks.length - restoredTasks),
  };
}

export async function respond(c: Context<AppEnv>, run: () => Promise<object>): Promise<Response> {
  try {
    return c.json(await run());
  } catch (error) {
    if (error instanceof TaskError) return jsonError(c, error.status, error.code, error.message);
    throw error;
  }
}

export async function respondWithBody(
  c: Context<AppEnv>,
  run: (body: Record<string, unknown>) => Promise<object>,
  maxBytes?: number,
): Promise<Response> {
  const parsed = await readJsonObject(c, maxBytes);
  return parsed.ok ? respond(c, () => run(parsed.value)) : parsed.response;
}

export const handleListTasks = (c: Context<AppEnv>) => respond(c, () => loadBoard(c.env, c.get("identity")));

export const handleCreateTask = (c: Context<AppEnv>) =>
  respondWithBody(c, (body) => createCompanyTask(c.env, c.get("identity"), body));

export const handleUpdateTask = (c: Context<AppEnv>) =>
  respondWithBody(c, (body) => updateCompanyTask(c.env, c.get("identity"), c.req.param("id") ?? "", body));

export const handleDeleteTask = (c: Context<AppEnv>) =>
  respond(c, async () => {
    const row = await setDeleted(c.env, c.get("identity"), c.req.param("id") ?? "", true);
    return { id: row.id, deleted: true };
  });

export const handleRestoreTask = (c: Context<AppEnv>) =>
  respond(c, async () => ({
    task: presentTask(await setDeleted(c.env, c.get("identity"), c.req.param("id") ?? "", false)),
  }));

export const handleListTaskUpdates = (c: Context<AppEnv>) =>
  respond(c, async () => {
    const identity = c.get("identity");
    await getTask(c.env, identity, c.req.param("id") ?? "");
    const rows = await c.env.DB.prepare(
      "SELECT * FROM company_task_updates WHERE workspace_id = ? AND task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 200",
    )
      .bind(identity.workspace_id, c.req.param("id"))
      .all<CompanyTaskUpdateRow>();
    return { updates: rows.results ?? [] };
  });

export const handleAddTaskUpdate = (c: Context<AppEnv>) =>
  respondWithBody(c, (body) => addTaskUpdate(c.env, c.get("identity"), c.req.param("id") ?? "", body.body));

export const handleRecordTestResult = (c: Context<AppEnv>) =>
  respondWithBody(c, (body) => recordTestResult(c.env, c.get("identity"), c.req.param("id") ?? "", body));

export const handleAddPresets = (c: Context<AppEnv>) =>
  respondWithBody(c, (body) => addPresets(c.env, c.get("identity"), body));

export const handleExportTasks = (c: Context<AppEnv>) =>
  respond(c, async () => {
    const identity = c.get("identity");
    if (identity.board_view === "mine") requireManager(identity);
    const ws = identity.workspace_id;
    const [tasks, updates, companies, people] = await Promise.all([
      c.env.DB.prepare("SELECT * FROM company_tasks WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY created_at")
        .bind(ws)
        .all<CompanyTaskRow>(),
      c.env.DB.prepare(
        `SELECT u.* FROM company_task_updates u
           JOIN company_tasks t ON t.id = u.task_id AND t.deleted_at IS NULL AND t.workspace_id = ?
          WHERE u.workspace_id = ? ORDER BY u.created_at`,
      )
        .bind(ws, ws)
        .all<CompanyTaskUpdateRow>(),
      listCompanies(c.env, ws),
      c.env.DB.prepare("SELECT name FROM task_people WHERE workspace_id = ? ORDER BY created_at, name")
        .bind(ws)
        .all<{ name: string }>(),
    ]);
    return {
      format: "snxwboard-company-tasks",
      version: 1,
      exported_at: nowIso(),
      companies,
      people: (people.results ?? []).map((person) => person.name),
      tasks: (tasks.results ?? []).map(presentTask),
      updates: updates.results ?? [],
    };
  });

export const handleImportTasks = (c: Context<AppEnv>) =>
  respondWithBody(c, (body) => importBackup(c.env, c.get("identity"), body), MAX_IMPORT_BYTES);

export const handleCreateCompany = (c: Context<AppEnv>) =>
  respondWithBody(c, async (body) => {
    const identity = c.get("identity");
    requireManager(identity);
    const name = requiredText(body.name, "name", 60);
    const fullName = textField(body.full_name ?? null, "full_name", 200) || null;
    const now = nowIso();
    const company = await c.env.DB.prepare(
      `INSERT INTO companies (id, workspace_id, name, full_name, created_by, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM companies WHERE workspace_id = ? AND lower(name) = lower(?)
        )
       RETURNING *`,
    )
      .bind(
        newId("co"),
        identity.workspace_id,
        name,
        fullName,
        identity.handle,
        now,
        now,
        identity.workspace_id,
        name,
      )
      .first<CompanyRow>();
    if (!company) throw new TaskError(409, "conflict", "A company with that name already exists");
    await notify(c.env, identity.workspace_id);
    return { company };
  });

export const handleDeleteCompany = (c: Context<AppEnv>) =>
  respond(c, async () => {
    const identity = c.get("identity");
    requireManager(identity);
    const ws = identity.workspace_id;
    const id = c.req.param("id") ?? "";
    const removed = await c.env.DB.prepare(
      `DELETE FROM companies WHERE id = ? AND workspace_id = ?
        AND NOT EXISTS (
          SELECT 1 FROM company_tasks
           WHERE company_id = companies.id AND workspace_id = companies.workspace_id AND deleted_at IS NULL
        )
       RETURNING id`,
    )
      .bind(id, ws)
      .first();
    if (!removed) {
      const exists = await c.env.DB.prepare("SELECT id FROM companies WHERE id = ? AND workspace_id = ?")
        .bind(id, ws)
        .first();
      throw exists
        ? new TaskError(409, "company_in_use", "Move or delete this company's tasks first")
        : new TaskError(404, "not_found", "Company not found");
    }
    await notify(c.env, ws);
    return { id, deleted: true };
  });

export const handleCreatePerson = (c: Context<AppEnv>) =>
  respondWithBody(c, async (body) => {
    const identity = c.get("identity");
    requireManager(identity);
    const name = requiredText(body.name, "name", 40);
    await c.env.DB.prepare(
      `INSERT INTO task_people (workspace_id, name, created_by, created_at)
       VALUES (?, ?, ?, ?) ON CONFLICT(workspace_id, name) DO NOTHING`,
    )
      .bind(identity.workspace_id, name, identity.handle, nowIso())
      .run();
    await notify(c.env, identity.workspace_id);
    return { name };
  });

export const handleDeletePerson = (c: Context<AppEnv>) =>
  respond(c, async () => {
    const identity = c.get("identity");
    requireManager(identity);
    const ws = identity.workspace_id;
    const name = c.req.param("name") ?? "";
    const member = await c.env.DB.prepare(
      "SELECT id, handle, role FROM identities WHERE person = ? AND workspace_id = ?",
    )
      .bind(name, ws)
      .first<{ id: string; handle: string; role: string }>();
    if (member && !isPrivileged(identity)) {
      throw new TaskError(403, "forbidden", "Only owner or admin may remove someone who can sign in");
    }
    if (member?.role === "owner") {
      throw new TaskError(403, "forbidden", "Owner identities cannot be removed through people deletion");
    }
    if (member?.role === "admin" && identity.role !== "owner") {
      throw new TaskError(403, "forbidden", "Only an owner may remove an admin's linked identity");
    }
    const personRow = await c.env.DB.prepare(
      "SELECT name FROM task_people WHERE workspace_id = ? AND name = ?",
    )
      .bind(ws, name)
      .first<{ name: string }>();
    if (!personRow) throw new TaskError(404, "not_found", "Person not found");
    const deletePersonSql =
      identity.role === "owner"
        ? "DELETE FROM task_people WHERE workspace_id = ? AND name = ?"
        : `DELETE FROM task_people
            WHERE workspace_id = ? AND name = ?
              AND NOT EXISTS (
                SELECT 1 FROM identities i
                 WHERE i.workspace_id = task_people.workspace_id
                   AND i.person = task_people.name
                   AND i.role IN ('owner', 'admin')
              )`;
    const statements = [
      c.env.DB.prepare(deletePersonSql).bind(ws, name),
      c.env.DB.prepare(
        `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
         SELECT ?, ?, ?, 'person.delete', ?, ?, ?
          WHERE changes() > 0`,
      ).bind(
        ws,
        newId("aud"),
        identity.handle,
        name,
        JSON.stringify(member ? { identity_id: member.id } : {}),
        nowIso(),
      ),
    ];
    if (member) {
      const roleGuard = identity.role === "owner" ? "" : " AND role NOT IN ('owner', 'admin')";
      statements.push(
        ...revokeAccessStmts(c.env, member.id, ws),
        c.env.DB.prepare(
          `UPDATE identities SET person = NULL, board_view = 'mine'
            WHERE id = ? AND workspace_id = ?${roleGuard}`,
        ).bind(member.id, ws),
      );
    }
    const results = await c.env.DB.batch(statements);
    if (Number(results[0]?.meta?.changes ?? 0) === 0) {
      throw new TaskError(404, "not_found", "Person not found");
    }
    let streamsError = false;
    if (member) {
      try {
        await closeIdentityStreams(c.env, ws, member.id);
      } catch (error) {
        streamsError = true;
        console.error("failed to close person streams", error);
      }
    }
    await notify(c.env, ws);
    return { name, deleted: true, ...(streamsError ? { streams_error: true } : {}) };
  });
