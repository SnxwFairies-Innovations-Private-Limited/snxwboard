import type { Context } from "hono";
import type {
  AppEnv,
  CardRow,
  Env,
  Identity,
  MessageRow,
  PresenceRow,
} from "./types";
import {
  broadcast,
  createMessage,
  getOpenBlockersForCard,
  getWipCapState,
  hubStub,
  listActiveStandards,
  messagePayload,
} from "./core";
import { ClipError, clipUrlToNote } from "./clip";
import { canActFor, isPrivileged } from "./auth";
import {
  PayloadTooLargeError,
  isRecord,
  newId,
  normalizeHandle,
  nowIso,
  optionalString,
  readCappedBody,
  utf8Length,
} from "./http";
import { computeFactorySummary, listNormalizedOpsEvents } from "./ops";
import {
  SandboxError,
  dispatchCardSandbox,
  listSandboxRuns,
  stopSandboxRun,
} from "./sandbox";
import {
  TASK_CATEGORIES,
  TASK_KINDS,
  TASK_PRIORITIES,
  TASK_STAGES,
  TaskError,
  createCompanyTask,
  queryCompanyTasks,
  updateCompanyTask,
} from "./tasks";
import { REPEAT_RULES } from "./recurrence";
import { RATE_LIMITED_MESSAGE, takeRateLimit } from "./ratelimit";
import { consumeWorkspaceWriteQuota } from "./quotas";
import { listProjectsWithCounts, searchWorkspaceData } from "./workspace";
import {
  DocumentError,
  deleteDocument,
  getDocumentByKey,
  listDocuments,
  saveDocument,
  searchDocuments,
} from "./documents";

const MAX_MCP_BODY_BYTES = 1024 * 1024;
const RATE_LIMITED_CODE = -32029;

class McpToolError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly httpStatus = 200,
    readonly data?: unknown,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "McpToolError";
  }
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TASK_FIELDS = {
  title: { type: "string", maxLength: 200 },
  company_id: { type: ["string", "null"], description: "Company id from list_company_tasks. Null means group-wide." },
  category: { type: "string", enum: TASK_CATEGORIES },
  owner: { type: ["string", "null"], description: "Name of the person responsible" },
  kind: { type: "string", enum: TASK_KINDS, description: "Use test for something a person should check" },
  link: { type: "string", maxLength: 500, description: "Page to open for this task, http(s) only" },
  stage: { type: "string", enum: TASK_STAGES },
  priority: { type: "string", enum: TASK_PRIORITIES },
  due_date: { type: ["string", "null"], description: "YYYY-MM-DD" },
  repeat_rule: { type: "string", enum: REPEAT_RULES },
  note: { type: "string", maxLength: 3000 },
  proof: { type: "string", maxLength: 500, description: "Link or acknowledgement number" },
  steps: {
    type: "array",
    maxItems: 50,
    items: {
      type: "object",
      properties: { text: { type: "string" }, done: { type: "boolean" } },
      required: ["text"],
      additionalProperties: false,
    },
  },
};

const TOOLS: ToolDefinition[] = [
  {
    name: "whats_running",
    description:
      "Read the live board: agent presence, cards in flight or blocked, and unread message counts per handle.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "claim_lease",
    description:
      "Claim a card with an optimistic version check. Returns 409-equivalent JSON-RPC error on a stale version or a lease held by another agent.",
    inputSchema: {
      type: "object",
      properties: {
        card_id: { type: "string", description: "Card id, e.g. card_..." },
        version: { type: "integer", minimum: 1, description: "Version the caller read; stale values conflict." },
        ttl_seconds: {
          type: "integer",
          minimum: 30,
          maximum: 86_400,
          description: "Lease lifetime. Defaults to 900 seconds.",
        },
      },
      required: ["card_id", "version"],
      additionalProperties: false,
    },
  },
  {
    name: "post_message",
    description: "Send an unread message to another handle. The caller may only post as itself unless owner/admin.",
    inputSchema: {
      type: "object",
      properties: {
        to_handle: { type: "string", description: "Recipient handle, e.g. @agent" },
        body: { type: "string", description: "Message body" },
        thread_id: { type: "string" },
        card_id: { type: "string" },
        command: { type: "string" },
        from_handle: { type: "string", description: "Only owner/admin may set this to another handle." },
      },
      required: ["to_handle", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "submit_result",
    description:
      "Hand a leased card back for review (default). Only owner/admin may mark it done. Sends the summary to the card creator.",
    inputSchema: {
      type: "object",
      properties: {
        card_id: { type: "string" },
        summary: { type: "string" },
        status: { type: "string", enum: ["review", "done"] },
        version: { type: "integer", minimum: 1 },
      },
      required: ["card_id", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "read_standards",
    description: "Read the team standards that apply to this workspace.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional substring filter on title or body." },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "report_ops_event",
    description: "Record an ops event (blocked, broken, fixed, needs_you, info) on the shared board.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["blocked", "broken", "fixed", "needs_you", "info", "robot", "ci", "gate"] },
        title: { type: "string" },
        detail: { type: "string" },
        repo: { type: "string" },
        link: { type: "string" },
        resolves: { type: "string" },
      },
      required: ["kind", "title"],
      additionalProperties: false,
    },
  },
  {
    name: "list_ops_events",
    description: "List recent ops events with optional unresolved or repo filtering.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 200 },
        unresolved: { type: "boolean" },
        repo: { type: "string" },
        kind: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_factory_summary",
    description: "Return the 6-stage delivery factory metrics for the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        window_hours: { type: "integer", minimum: 1, maximum: 168 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_projects",
    description: "List tracked projects with card status counts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "search_workspace",
    description: "Search across cards, ops events, projects, notes, standards, and messages.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "dispatch_card",
    description: "Dispatch a ready card to an isolated Cloudflare Container sandbox (owner/admin only).",
    inputSchema: {
      type: "object",
      properties: {
        card_id: { type: "string" },
        tier: { type: "string", enum: ["lite", "standard", "heavy"] },
        agent: { type: "string", enum: ["opencode", "claude", "codex", "custom"] },
        repo: { type: "string", description: "Public GitHub repository as owner/name" },
        branch: { type: "string" },
        prompt: { type: "string" },
        max_duration_sec: { type: "integer", minimum: 60, maximum: 1800 },
        override_wip: { type: "boolean" },
      },
      required: ["card_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_runs",
    description: "List cloud sandbox runs with optional card_id or status filter.",
    inputSchema: {
      type: "object",
      properties: {
        card_id: { type: "string" },
        status: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "stop_run",
    description: "Stop an active cloud sandbox run immediately and release its card lease (owner/admin only).",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
      },
      required: ["run_id"],
      additionalProperties: false,
    },
  },
  {
    name: "clip_url",
    description:
      "Fetch a public HTTPS article, extract its title, authors, date and clean text without an LLM, and save it as a note tagged web-clip.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Public https:// URL" },
        project_id: { type: "string" },
        card_id: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        pinned: { type: "boolean" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "list_company_tasks",
    description:
      "List company tasks (compliance, banking, HR and other business work) with the company list. Open tasks only unless include_done or stage is set.",
    inputSchema: {
      type: "object",
      properties: {
        company_id: { type: "string" },
        owner: { type: "string" },
        stage: { type: "string", enum: TASK_STAGES },
        include_done: { type: "boolean" },
        due_within_days: {
          type: "integer",
          minimum: 0,
          maximum: 366,
          description: "Due by this many days from today in India. Includes overdue tasks.",
        },
        query: { type: "string", description: "Text to find in the title or notes" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_company_task",
    description: "Add a company task.",
    inputSchema: { type: "object", properties: TASK_FIELDS, required: ["title"], additionalProperties: false },
  },
  {
    name: "update_company_task",
    description:
      "Change a company task, post a progress update, or both. Moving a repeating task to done creates the next one.",
    inputSchema: {
      type: "object",
      properties: {
        ...TASK_FIELDS,
        task_id: { type: "string" },
        update: { type: "string", maxLength: 1000, description: "Progress update to post on the task" },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
  },
  {
    name: "save_document",
    description:
      "Create or upsert an unstructured document in the shared snxwboard document and agent-memory layer. Use this instead of writing .md files. Upserts when slug or id matches an existing document. Body up to 100 KiB.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional existing document id to update" },
        slug: { type: "string", description: "Stable slug for upsert (e.g. project-notes)" },
        title: { type: "string", maxLength: 300 },
        body: { type: "string", maxLength: 102400, description: "Document content, markdown welcome (max 100 KiB)" },
        tags: { type: "array", items: { type: "string", maxLength: 64 } },
        folder: { type: "string", maxLength: 80, description: "Category/folder for library grouping" },
        category: { type: "string", maxLength: 80, description: "Alias of folder" },
        pinned: { type: "boolean" },
        source_agent: { type: "string", maxLength: 120, description: "Agent or author that saved the document" },
        project_id: { type: "string", maxLength: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_document",
    description: "Read a shared document by id or slug.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        slug: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_documents",
    description: "List shared documents, newest or pinned first, filtered by tag, category/folder, project or pinned state.",
    inputSchema: {
      type: "object",
      properties: {
        tag: { type: "string" },
        category: { type: "string" },
        folder: { type: "string" },
        project_id: { type: "string" },
        pinned: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_documents",
    description: "Full-text search across shared document titles, bodies and tags.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        tag: { type: "string" },
        category: { type: "string" },
        project_id: { type: "string" },
        pinned: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "delete_document",
    description: "Delete a shared document by id or slug.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        slug: { type: "string" },
      },
      additionalProperties: false,
    },
  },
];

const RESOURCES = [
  {
    uri: "snxw://standards",
    name: "Team standards",
    description: "Active standards for this workspace, as JSON.",
    mimeType: "application/json",
  },
];

interface RpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface DispatchResult {
  response: unknown | null;
  httpStatus: number;
  retryAfter?: number;
}

function rpcResult(id: unknown, result: unknown): DispatchResult {
  return { response: { jsonrpc: "2.0", id, result }, httpStatus: 200 };
}

function rpcError(id: unknown, code: number, message: string, data?: unknown): DispatchResult {
  const error: RpcError = { code, message, ...(data === undefined ? {} : { data }) };
  return { response: { jsonrpc: "2.0", id, error }, httpStatus: 200 };
}

function hasId(request: RpcRequest): boolean {
  return Object.prototype.hasOwnProperty.call(request, "id") && request.id !== undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function whatsRunning(env: Env, workspaceId = "workspace"): Promise<unknown> {
  let presence: PresenceRow[] = [];
  try {
    const response = await hubStub(env, workspaceId).fetch("https://workspace-hub/presence");
    if (response.ok) {
      const body = (await response.json()) as { presence?: PresenceRow[] };
      presence = Array.isArray(body.presence) ? body.presence : [];
    }
  } catch {
    presence = [];
  }

  const cards = await env.DB.prepare(
    `SELECT id, title, status, assignee, lease_agent, lease_expires_at, version, updated_at
       FROM cards
      WHERE workspace_id = ? AND status IN ('running', 'review', 'blocked')
      ORDER BY updated_at DESC
      LIMIT 50`,
  )
    .bind(workspaceId)
    .all<Pick<CardRow, "id" | "title" | "status" | "assignee" | "lease_agent" | "lease_expires_at" | "version" | "updated_at">>();

  const unread = await env.DB.prepare(
    `SELECT to_handle, COUNT(*) AS unread
       FROM messages
      WHERE workspace_id = ? AND status = 'unread'
      GROUP BY to_handle
      ORDER BY unread DESC`,
  )
    .bind(workspaceId)
    .all<{ to_handle: string; unread: number }>();

  const wipCap = await getWipCapState(env, nowIso(), workspaceId);

  return {
    presence,
    cards: cards.results ?? [],
    unread: unread.results ?? [],
    wip_cap: wipCap,
    now: nowIso(),
  };
}

async function claimLease(env: Env, identity: Identity, args: Record<string, unknown>): Promise<unknown> {
  const cardId = asString(args.card_id);
  const version = Number(args.version);
  if (!cardId || !Number.isInteger(version) || version < 1) {
    throw new McpToolError(-32602, "card_id and an integer version are required", 200);
  }
  const ttlRaw = args.ttl_seconds === undefined ? 900 : Number(args.ttl_seconds);
  const ttl = Number.isInteger(ttlRaw) && ttlRaw >= 30 && ttlRaw <= 86_400 ? ttlRaw : 900;
  if (identity.role === "observer") {
    throw new McpToolError(-32003, "Observer identities cannot claim leases", 403, { status: 403 });
  }
  const handle = identity.handle;
  const workspaceId = identity.workspace_id || "workspace";
  const now = nowIso();
  const currentBefore = await env.DB.prepare("SELECT * FROM cards WHERE id = ? AND workspace_id = ?")
    .bind(cardId, workspaceId)
    .first<CardRow>();
  if (!currentBefore) {
    throw new McpToolError(-32004, "Card not found", 404, { status: 404 });
  }

  const blockers = await getOpenBlockersForCard(env.DB, cardId, workspaceId);
  if (blockers.length > 0) {
    throw new McpToolError(-32011, "Card is blocked by unfinished dependencies", 409, {
      status: 409,
      reason: "blocked_by_dependencies",
      blockers,
    });
  }

  if (
    !isPrivileged(identity) &&
    currentBefore.lease_agent !== handle &&
    (currentBefore.status === "triage" ||
      currentBefore.status === "todo" ||
      currentBefore.status === "ready")
  ) {
    const wipCap = await getWipCapState(env, now, workspaceId);
    if (wipCap.paused) {
      throw new McpToolError(
        -32010,
        "Human review queue is at WIP cap; wait for Needs You cards to clear before claiming new work",
        409,
        {
          status: 409,
          reason: "needs_you_wip_cap",
          active_needs_you: wipCap.active_needs_you,
          max_needs_you: wipCap.max_needs_you,
        },
      );
    }
  }

  const revision = newId("rev");
  const expires = new Date(Date.now() + ttl * 1000).toISOString();
  const nextVersion = version + 1;

  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE cards
          SET lease_agent = ?, lease_expires_at = ?, revision_token = ?, version = version + 1,
              status = CASE WHEN status IN ('triage','todo','ready') THEN 'running' ELSE status END,
              updated_at = ?
        WHERE id = ? AND workspace_id = ? AND version = ? AND status <> 'done'
          AND (lease_agent IS NULL OR lease_agent = ? OR (lease_expires_at IS NOT NULL AND lease_expires_at <= ?))
        RETURNING *`,
    ).bind(handle, expires, revision, now, cardId, workspaceId, version, handle, now),
    env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'card.lease_claim', ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM cards
           WHERE id = ? AND workspace_id = ? AND revision_token = ? AND version = ? AND lease_agent = ?
        )`,
    ).bind(
      workspaceId,
      newId("aud"),
      handle,
      cardId,
      JSON.stringify({ version_from: version, version_to: nextVersion, lease_expires_at: expires }),
      now,
      cardId,
      workspaceId,
      revision,
      nextVersion,
      handle,
    ),
  ]);

  const card = (results[0]?.results?.[0] ?? null) as CardRow | null;
  if (!card) {
    const current = await env.DB.prepare("SELECT * FROM cards WHERE id = ? AND workspace_id = ?")
      .bind(cardId, workspaceId)
      .first<CardRow>();
    if (!current) {
      throw new McpToolError(-32004, "Card not found", 404, { status: 404 });
    }
    throw new McpToolError(-32009, "Lease version conflict", 409, {
      status: 409,
      current_version: current.version,
      lease_agent: current.lease_agent,
      lease_expires_at: current.lease_expires_at,
    });
  }

  await broadcast(env, "card", card, workspaceId);
  return { card, version: card.version };
}

async function postMessage(env: Env, identity: Identity, args: Record<string, unknown>): Promise<unknown> {
  if (identity.role === "observer") {
    throw new McpToolError(-32003, "Observer identities cannot post messages", 403, { status: 403 });
  }
  const to = normalizeHandle(args.to_handle);
  if (!to) throw new McpToolError(-32602, "to_handle is invalid", 200);

  const requestedFrom = args.from_handle === undefined ? null : normalizeHandle(args.from_handle);
  if (args.from_handle !== undefined && !requestedFrom) {
    throw new McpToolError(-32602, "from_handle is invalid", 200);
  }
  const from = requestedFrom ?? identity.handle;
  if (!canActFor(identity, from)) {
    throw new McpToolError(-32003, "Caller may not post as another handle", 403, { status: 403 });
  }

  const body =
    typeof args.body === "string"
      ? args.body
      : args.body === undefined || args.body === null
        ? ""
        : JSON.stringify(args.body);
  if (!body || utf8Length(body) > 65_536) {
    throw new McpToolError(-32602, "body is required and must be at most 64 KiB", 200);
  }

  const result = await createMessage(env, {
    from_handle: from,
    to_handle: to,
    body,
    thread_id: optionalString(args.thread_id, 200),
    card_id: optionalString(args.card_id, 200),
    command: optionalString(args.command, 200),
    workspace_id: identity.workspace_id,
  });
  return result;
}

async function submitResult(env: Env, identity: Identity, args: Record<string, unknown>): Promise<unknown> {
  const cardId = asString(args.card_id);
  const summary = asString(args.summary);
  if (!cardId || !summary) throw new McpToolError(-32602, "card_id and summary are required", 200);
  if (utf8Length(summary) > 65_536) {
    throw new McpToolError(-32602, "summary must be at most 64 KiB", 200);
  }

  if (identity.role === "observer") {
    throw new McpToolError(-32003, "Observer identities cannot submit results", 403, { status: 403 });
  }
  if (args.status !== undefined && args.status !== "review" && args.status !== "done") {
    throw new McpToolError(-32602, 'status must be "review" or "done"', 200);
  }
  const status = args.status === "done" ? "done" : "review";
  const workspaceId = identity.workspace_id || "workspace";
  const card = await env.DB.prepare("SELECT * FROM cards WHERE id = ? AND workspace_id = ?")
    .bind(cardId, workspaceId)
    .first<CardRow>();
  if (!card) throw new McpToolError(-32004, "Card not found", 404, { status: 404 });

  if (!isPrivileged(identity)) {
    if (card.lease_agent !== identity.handle) {
      throw new McpToolError(-32003, "Only the lease holder may submit a result", 403, { status: 403 });
    }
    if (status === "done") {
      throw new McpToolError(-32003, "A builder cannot approve its own work", 403, {
        status: 403,
        reason: "self_approval_forbidden",
      });
    }
  }

  const expectedVersion =
    args.version === undefined ? card.version : Number(args.version);
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new McpToolError(-32602, "version must be a positive integer", 200);
  }
  if (expectedVersion !== card.version) {
    throw new McpToolError(-32009, "Card version conflict", 409, {
      status: 409,
      current_version: card.version,
    });
  }

  const now = nowIso();
  const revision = newId("rev");
  const nextVersion = card.version + 1;
  const messageId = newId("msg");

  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE cards
          SET status = ?, snoozed_until = NULL, revision_token = ?, version = version + 1,
              lease_agent = CASE WHEN ? = 'done' THEN NULL ELSE lease_agent END,
              lease_expires_at = CASE WHEN ? = 'done' THEN NULL ELSE lease_expires_at END,
              updated_at = ?
        WHERE id = ? AND workspace_id = ? AND version = ? AND (? = 1 OR lease_agent = ?)
        RETURNING *`,
    ).bind(
      status,
      revision,
      status,
      status,
      now,
      cardId,
      workspaceId,
      expectedVersion,
      isPrivileged(identity) ? 1 : 0,
      identity.handle,
    ),
    env.DB.prepare(
      `INSERT INTO audit_events (workspace_id, id, actor, action, subject, detail, created_at)
       SELECT ?, ?, ?, 'card.submit_result', ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM cards
           WHERE id = ? AND workspace_id = ? AND revision_token = ? AND version = ?
        )`,
    ).bind(
      workspaceId,
      newId("aud"),
      identity.handle,
      cardId,
      JSON.stringify({
        status,
        version_from: expectedVersion,
        version_to: nextVersion,
        lease_cleared: status === "done",
      }),
      now,
      cardId,
      workspaceId,
      revision,
      nextVersion,
    ),
    env.DB.prepare(
      `INSERT INTO messages
         (workspace_id, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at)
       SELECT workspace_id, ?, NULL, ?, ?, created_by, 'submit_result', ?, 'unread', ?, ?
         FROM cards
        WHERE id = ? AND workspace_id = ? AND revision_token = ? AND version = ?
          AND created_by IS NOT NULL AND created_by <> ?
       RETURNING seq, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at`,
    ).bind(
      messageId,
      cardId,
      identity.handle,
      summary,
      now,
      now,
      cardId,
      workspaceId,
      revision,
      nextVersion,
      identity.handle,
    ),
  ]);

  const updated = (results[0]?.results?.[0] ?? null) as CardRow | null;
  if (!updated) {
    throw new McpToolError(-32009, "Card version conflict", 409, { status: 409 });
  }
  const message = (results[2]?.results?.[0] ?? null) as MessageRow | null;

  await broadcast(env, "card", updated, workspaceId);
  if (message) await broadcast(env, "message", messagePayload(message), workspaceId);

  return {
    card: updated,
    message: message ? { seq: message.seq, id: message.id, status: message.status } : null,
  };
}

async function readStandards(
  env: Env,
  args: Record<string, unknown>,
  workspaceId = "workspace",
): Promise<unknown> {
  const query = asString(args.query);
  const limitRaw = Number(args.limit);
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 200 ? limitRaw : 100;
  return { standards: await listActiveStandards(env.DB, query || undefined, limit, workspaceId) };
}

async function reportOpsEvent(env: Env, identity: Identity, args: Record<string, unknown>): Promise<unknown> {
  if (identity.role === "observer") {
    throw new McpToolError(-32003, "Observer identities cannot report ops events", 403, { status: 403 });
  }
  const kind = asString(args.kind);
  const title = asString(args.title).slice(0, 200);
  if (!kind || !title) {
    throw new McpToolError(-32602, "kind and title are required", 200);
  }
  const id = newId("ops");
  const now = nowIso();
  const severity =
    kind === "broken" ? "bad" : kind === "needs_you" || kind === "blocked" ? "you" : kind === "fixed" ? "ok" : "info";
  const payload = {
    kind,
    severity,
    title,
    detail: optionalString(args.detail, 2000),
    repo: optionalString(args.repo, 200),
    link: optionalString(args.link, 500),
    resolves: optionalString(args.resolves, 200),
    actor: identity.handle,
  };
  const workspaceId = identity.workspace_id || "workspace";
  await env.DB.prepare(
    `INSERT INTO ops_events (workspace_id, id, type, source, payload, resolves, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(workspaceId, id, kind, identity.handle, JSON.stringify(payload), payload.resolves, now)
    .run();
  await broadcast(
    env,
    "ops",
    { events: [{ id, type: kind, source: identity.handle, payload, received_at: now }] },
    workspaceId,
  );
  return { id, type: kind, received_at: now };
}

async function listOpsEventsTool(
  env: Env,
  args: Record<string, unknown>,
  workspaceId = "workspace",
): Promise<unknown> {
  const limitRaw = Number(args.limit);
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 200 ? limitRaw : 50;
  const events = await listNormalizedOpsEvents(env, {
    limit,
    unresolved: args.unresolved === true,
    repo: asString(args.repo) || undefined,
    type: asString(args.kind) || undefined,
    workspaceId,
  });
  return { events };
}

async function getFactorySummaryTool(
  env: Env,
  args: Record<string, unknown>,
  workspaceId = "workspace",
): Promise<unknown> {
  const windowRaw = Number(args.window_hours);
  const windowHours = Number.isInteger(windowRaw) && windowRaw >= 1 && windowRaw <= 168 ? windowRaw : 24;
  return { summary: await computeFactorySummary(env, windowHours, workspaceId) };
}

async function listProjectsTool(env: Env, workspaceId = "workspace"): Promise<unknown> {
  return { projects: await listProjectsWithCounts(env, workspaceId) };
}

async function searchWorkspaceTool(
  env: Env,
  args: Record<string, unknown>,
  workspaceId = "workspace",
): Promise<unknown> {
  const query = asString(args.query);
  const limitRaw = Number(args.limit);
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 50 ? limitRaw : 15;
  return { query, results: await searchWorkspaceData(env, query, limit, workspaceId) };
}

async function dispatchCardTool(env: Env, identity: Identity, args: Record<string, unknown>): Promise<unknown> {
  const cardId = asString(args.card_id);
  if (!cardId) throw new McpToolError(-32602, "card_id is required", 200);
  try {
    return await dispatchCardSandbox(env, identity, cardId, args);
  } catch (err) {
    if (err instanceof SandboxError) {
      throw new McpToolError(-32020, err.message, err.status, {
        status: err.status,
        reason: err.code,
        detail: err.detail,
      });
    }
    throw err;
  }
}

async function listRunsTool(
  env: Env,
  args: Record<string, unknown>,
  workspaceId = "workspace",
): Promise<unknown> {
  const runs = await listSandboxRuns(
    env.DB,
    {
      card_id: asString(args.card_id) || undefined,
      status: asString(args.status) || undefined,
      limit: args.limit !== undefined ? Number(args.limit) : undefined,
    },
    workspaceId,
  );
  return { runs };
}

async function stopRunTool(env: Env, identity: Identity, args: Record<string, unknown>): Promise<unknown> {
  const runId = asString(args.run_id);
  if (!runId) throw new McpToolError(-32602, "run_id is required", 200);
  try {
    return await stopSandboxRun(env, identity, runId);
  } catch (err) {
    if (err instanceof SandboxError) {
      throw new McpToolError(-32021, err.message, err.status, {
        status: err.status,
        reason: err.code,
      });
    }
    throw err;
  }
}

async function clipUrlTool(env: Env, identity: Identity, args: Record<string, unknown>): Promise<unknown> {
  const retryAfter = takeRateLimit(env, identity.handle, "clip", 1, Date.now(), identity.workspace_id || "workspace");
  if (retryAfter !== null) {
    throw new McpToolError(RATE_LIMITED_CODE, RATE_LIMITED_MESSAGE, 429, {
      status: 429,
      reason: "rate_limited",
      retry_after_seconds: retryAfter,
    }, retryAfter);
  }
  try {
    return await clipUrlToNote(env, identity, args);
  } catch (err) {
    if (err instanceof ClipError) {
      throw new McpToolError(-32022, err.message, err.status, {
        status: err.status,
        reason: err.code,
      });
    }
    throw err;
  }
}

async function runTaskTool(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof TaskError) {
      throw new McpToolError(err.status === 400 ? -32602 : -32023, err.message, err.status === 400 ? 200 : err.status, {
        status: err.status,
        reason: err.code,
      });
    }
    throw err;
  }
}

async function updateCompanyTaskTool(env: Env, identity: Identity, args: Record<string, unknown>): Promise<unknown> {
  const { task_id: rawId, ...fields } = args;
  const id = asString(rawId);
  if (!id) throw new McpToolError(-32602, "task_id is required", 200);
  return runTaskTool(() => updateCompanyTask(env, identity, id, fields));
}

async function runDocumentTool(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof DocumentError) {
      const rpcCode = err.status === 400 ? -32602 : err.status === 404 ? -32024 : -32023;
      const httpStatus = err.status === 400 ? 200 : err.status;
      throw new McpToolError(rpcCode, err.message, httpStatus, {
        status: err.status === 400 ? 400 : err.status,
        reason: err.code,
      });
    }
    throw err;
  }
}

function documentKey(args: Record<string, unknown>): { id?: string | null; slug?: string | null } {
  const id = asString(args.id) || null;
  const slug = asString(args.slug) || null;
  if (!id && !slug) throw new McpToolError(-32602, "id or slug is required", 200);
  return { id, slug };
}

const READ_ONLY_MCP_TOOLS = new Set([
  "whats_running",
  "read_standards",
  "list_ops_events",
  "get_factory_summary",
  "list_projects",
  "search_workspace",
  "list_runs",
  "list_company_tasks",
  "read_document",
  "list_documents",
  "search_documents",
]);

const HANDLERS: Record<
  string,
  (env: Env, identity: Identity, args: Record<string, unknown>) => Promise<unknown>
> = {
  whats_running: (env, identity) => whatsRunning(env, identity.workspace_id),
  claim_lease: (env, identity, args) => claimLease(env, identity, args),
  post_message: (env, identity, args) => postMessage(env, identity, args),
  submit_result: (env, identity, args) => submitResult(env, identity, args),
  read_standards: (env, identity, args) => readStandards(env, args, identity.workspace_id),
  report_ops_event: (env, identity, args) => reportOpsEvent(env, identity, args),
  list_ops_events: (env, identity, args) => listOpsEventsTool(env, args, identity.workspace_id),
  get_factory_summary: (env, identity, args) =>
    getFactorySummaryTool(env, args, identity.workspace_id),
  list_projects: (env, identity) => listProjectsTool(env, identity.workspace_id),
  search_workspace: (env, identity, args) =>
    searchWorkspaceTool(env, args, identity.workspace_id),
  dispatch_card: (env, identity, args) => dispatchCardTool(env, identity, args),
  list_runs: (env, identity, args) => listRunsTool(env, args, identity.workspace_id),
  stop_run: (env, identity, args) => stopRunTool(env, identity, args),
  clip_url: (env, identity, args) => clipUrlTool(env, identity, args),
  list_company_tasks: (env, identity, args) =>
    runTaskTool(() => queryCompanyTasks(env, args, identity.workspace_id)),
  create_company_task: (env, identity, args) => runTaskTool(() => createCompanyTask(env, identity, args)),
  update_company_task: (env, identity, args) => updateCompanyTaskTool(env, identity, args),
  save_document: (env, identity, args) => runDocumentTool(() => saveDocument(env, identity, args)),
  read_document: (env, identity, args) =>
    runDocumentTool(async () => {
      const key = documentKey(args);
      const document = await getDocumentByKey(env, key, identity.workspace_id);
      if (!document) {
        throw new DocumentError(404, "not_found", "Document not found");
      }
      return { document };
    }),
  list_documents: (env, identity, args) =>
    runDocumentTool(async () => {
      const pinned = typeof args.pinned === "boolean" ? args.pinned : undefined;
      const limit = args.limit !== undefined ? Number(args.limit) : undefined;
      const documents = await listDocuments(
        env,
        {
          tag: asString(args.tag) || undefined,
          category: asString(args.category) || asString(args.folder) || undefined,
          project_id: asString(args.project_id) || undefined,
          pinned,
          limit: Number.isInteger(limit) ? limit : undefined,
        },
        identity.workspace_id,
      );
      return { documents };
    }),
  search_documents: (env, identity, args) =>
    runDocumentTool(async () => {
      const query = asString(args.query);
      const pinned = typeof args.pinned === "boolean" ? args.pinned : undefined;
      const limit = args.limit !== undefined ? Number(args.limit) : undefined;
      const documents = await searchDocuments(
        env,
        query,
        {
          tag: asString(args.tag) || undefined,
          category: asString(args.category) || asString(args.folder) || undefined,
          project_id: asString(args.project_id) || undefined,
          pinned,
          limit: Number.isInteger(limit) ? limit : undefined,
        },
        identity.workspace_id,
      );
      return { query, documents };
    }),
  delete_document: (env, identity, args) =>
    runDocumentTool(async () => {
      const key = documentKey(args);
      return deleteDocument(env, identity, key);
    }),
};

async function dispatch(request: RpcRequest, identity: Identity, env: Env): Promise<DispatchResult> {
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return { ...rpcError(null, -32600, "Invalid Request"), httpStatus: 400 };
  }
  const id = hasId(request) ? request.id : null;
  const method = request.method;

  if (!hasId(request)) {
    return { response: null, httpStatus: 202 };
  }

  if (method === "initialize") {
    return rpcResult(id, {
      protocolVersion: "2025-06-18",
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: { name: "snxwboard-edge", version: "0.1.0" },
      instructions:
        "Use whats_running before touching a repo another agent may hold. Claim a card with its current version; post messages with post_message. Save unstructured notes, research and memory with save_document instead of creating .md files.",
    });
  }
  if (method === "ping") return rpcResult(id, {});
  if (method === "tools/list") return rpcResult(id, { tools: TOOLS });
  if (method === "resources/list") return rpcResult(id, { resources: RESOURCES });

  if (method === "tools/call") {
    const params = isRecord(request.params) ? request.params : {};
    const name = asString(params.name);
    const args = isRecord(params.arguments) ? params.arguments : {};
    const handler = Object.prototype.hasOwnProperty.call(HANDLERS, name)
      ? HANDLERS[name]
      : undefined;
    if (!handler) return rpcError(id, -32602, `Unknown tool: ${name || "(missing)"}`);

    if (!READ_ONLY_MCP_TOOLS.has(name)) {
      const quota = await consumeWorkspaceWriteQuota(
        env,
        identity.workspace_id || "workspace",
        utf8Length(JSON.stringify(args)),
      );
      if (!quota.ok) {
        return {
          ...rpcError(id, RATE_LIMITED_CODE, "Daily workspace write quota exceeded", {
            status: 429,
            reason: "quota_exceeded",
            retry_after_seconds: quota.retryAfter,
          }),
          httpStatus: 429,
          retryAfter: quota.retryAfter,
        };
      }
    }

    try {
      const result = await handler(env, identity, args);
      return rpcResult(id, {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
        isError: false,
      });
    } catch (error) {
      if (error instanceof McpToolError) {
        return {
          ...rpcError(id, error.code, error.message, error.data),
          httpStatus: error.httpStatus,
          retryAfter: error.retryAfter,
        };
      }
      console.error("MCP tool failed", error);
      return rpcError(id, -32603, "Internal error");
    }
  }

  if (method === "resources/read") {
    const params = isRecord(request.params) ? request.params : {};
    const uri = asString(params.uri);
    if (uri !== "snxw://standards") {
      return rpcError(id, -32602, `Unknown resource: ${uri || "(missing)"}`, { status: 404 });
    }
    const standards = await readStandards(env, {}, identity.workspace_id);
    return rpcResult(id, {
      contents: [
        { uri, mimeType: "application/json", text: JSON.stringify(standards) },
      ],
    });
  }

  return rpcError(id, -32601, `Method not found: ${method}`);
}

export async function handleMcp(c: Context<AppEnv>, identity: Identity): Promise<Response> {
  if (c.req.method !== "POST") {
    return c.json({ error: { code: "method_not_allowed", message: "POST only" } }, 405);
  }

  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await readCappedBody(c.req.raw, MAX_MCP_BODY_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large" } },
        413,
      );
    }
    return c.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      400,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return c.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      400,
    );
  }

  const batch = Array.isArray(parsed);
  const requests: unknown[] = batch ? (parsed as unknown[]) : [parsed];
  if (requests.length === 0) {
    return c.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
      400,
    );
  }
  if (requests.length > 10) {
    return c.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batch too large" } },
      413,
    );
  }

  const batchRetryAfter = takeRateLimit(
    c.env,
    identity.handle,
    "general",
    requests.length - 1,
    Date.now(),
    identity.workspace_id || "workspace",
  );
  if (batchRetryAfter !== null) {
    c.header("retry-after", String(batchRetryAfter));
    return c.json(
      { jsonrpc: "2.0", id: null, error: { code: RATE_LIMITED_CODE, message: RATE_LIMITED_MESSAGE } },
      429,
    );
  }

  const responses: unknown[] = [];
  let singleStatus = 200;
  for (const rawRequest of requests) {
    if (!isRecord(rawRequest)) {
      responses.push({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
      continue;
    }
    const result = await dispatch(rawRequest as RpcRequest, identity, c.env);
    if (result.response !== null) responses.push(result.response);
    if (!batch) {
      singleStatus = result.httpStatus;
      if (result.retryAfter !== undefined) c.header("retry-after", String(result.retryAfter));
    }
  }

  if (responses.length === 0) return new Response(null, { status: 202 });
  const status = batch ? 200 : singleStatus;
  return c.json(batch ? responses : responses[0], status as 200);
}
