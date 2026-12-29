import type { Context } from "hono";
import type { D1PreparedStatement } from "@cloudflare/workers-types";
import type { AppEnv, BoardView, Env, Identity, Role } from "./types";
import { SESSION_TOKEN_PREFIX, isPrivileged, parseBearer, sha256Hex } from "./auth";
import { auditStmt, hubStub } from "./core";
import { newId, nowIso } from "./http";
import { TaskError, oneOf, requiredText, respond, respondWithBody } from "./tasks";
import { parseMaxIdentities } from "./quotas";

const DAY_MS = 86_400_000;
const INVITE_DAYS = 7;
const SESSION_DAYS = 90;
const INVITE_USED = "This sign-in link was already used or has expired. Ask for a new one.";
const ACCESS_CHOICES = ["none", "mine", "company", "full"] as const;

interface MemberRow {
  id: string;
  handle: string;
  person: string;
  role: Role;
  board_view: BoardView;
  sessions: number;
  invites: number;
}

function requirePrivileged(identity: Identity): void {
  if (!isPrivileged(identity)) throw new TaskError(403, "forbidden", "Only owner or admin may manage sign-ins");
}

function randomToken(prefix = ""): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return prefix + [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const inDays = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();

export function revokeAccessStmts(
  env: Env,
  identityId: string,
  workspaceId = "workspace",
): D1PreparedStatement[] {
  const now = nowIso();
  return [
    env.DB.prepare("DELETE FROM identity_sessions WHERE identity_id = ?").bind(identityId),
    env.DB.prepare("DELETE FROM identity_invites WHERE identity_id = ?").bind(identityId),
    env.DB.prepare(
      "UPDATE identities SET session_version = session_version + 1, token_hash = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?",
    ).bind(now, identityId, workspaceId),
    env.DB.prepare(
      `UPDATE devices SET revoked_at = ?, updated_at = ?
        WHERE owner_identity_id = ? AND workspace_id = ? AND revoked_at IS NULL`,
    ).bind(now, now, identityId, workspaceId),
  ];
}

export async function closeStreams(
  env: Env,
  handle: string | null,
  workspaceId = "workspace",
  deviceId?: string | null,
  identityId?: string | null,
): Promise<void> {
  const url = new URL("https://workspace-hub/streams");
  if (handle) url.searchParams.set("handle", handle);
  if (deviceId) url.searchParams.set("device_id", deviceId);
  if (identityId) url.searchParams.set("identity_id", identityId);
  await hubStub(env, workspaceId).fetch(url.toString(), { method: "DELETE" });
}

export async function closeIdentityStreams(
  env: Env,
  workspaceId: string,
  identityId: string,
): Promise<void> {
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const url = new URL("https://workspace-hub/streams");
      url.searchParams.set("identity_id", identityId);
      const response = await hubStub(env, workspaceId).fetch(url.toString(), { method: "DELETE" });
      if (!response.ok) throw new Error(`hub status ${response.status}`);
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "hub error";
    }
  }
  throw new Error(`failed to close identity streams: ${lastError}`);
}

export async function identityHasActiveAccess(
  env: Env,
  workspaceId: string,
  identityId: string,
): Promise<boolean> {
  const now = nowIso();
  const row = await env.DB.prepare(
    `SELECT
       CASE WHEN i.token_hash IS NOT NULL THEN 1 ELSE 0 END AS has_token,
       (SELECT COUNT(*) FROM identity_sessions s WHERE s.identity_id = i.id AND s.expires_at > ?) AS sessions,
       (SELECT COUNT(*) FROM identity_invites v WHERE v.identity_id = i.id AND v.expires_at > ?) AS invites,
       (SELECT COUNT(*) FROM devices d
         WHERE d.owner_identity_id = i.id AND d.workspace_id = i.workspace_id AND d.revoked_at IS NULL) AS devices
       FROM identities i
      WHERE i.id = ? AND i.workspace_id = ?`,
  )
    .bind(now, now, identityId, workspaceId)
    .first<{ has_token: number; sessions: number; invites: number; devices: number }>();
  if (!row) return false;
  return (
    Number(row.has_token) > 0 ||
    Number(row.sessions) > 0 ||
    Number(row.invites) > 0 ||
    Number(row.devices) > 0
  );
}

export async function teamMemberExists(
  env: Env,
  workspaceId: string,
  person: string,
): Promise<boolean> {
  if (!person) return false;
  const member = await env.DB.prepare(
    "SELECT 1 AS ok FROM identities WHERE workspace_id = ? AND person = ? AND role NOT IN ('owner', 'admin') LIMIT 1",
  )
    .bind(workspaceId, person)
    .first<{ ok: number }>();
  return Boolean(member);
}

export async function teamMemberHasActiveAccess(
  env: Env,
  workspaceId: string,
  person: string,
): Promise<boolean> {
  if (!person) return false;
  const member = await env.DB.prepare(
    "SELECT id FROM identities WHERE workspace_id = ? AND person = ? AND role NOT IN ('owner', 'admin') LIMIT 1",
  )
    .bind(workspaceId, person)
    .first<{ id: string }>();
  if (!member) return false;
  return identityHasActiveAccess(env, workspaceId, member.id);
}

export async function revokeIdentityAccess(
  env: Env,
  identityId: string,
  workspaceId = "workspace",
): Promise<void> {
  const devices = await env.DB.prepare(
    "SELECT id FROM devices WHERE owner_identity_id = ? AND workspace_id = ? AND revoked_at IS NULL",
  )
    .bind(identityId, workspaceId)
    .all<{ id: string }>();
  await env.DB.batch(revokeAccessStmts(env, identityId, workspaceId));
  await closeIdentityStreams(env, workspaceId, identityId);
  for (const device of devices.results ?? []) {
    await closeStreams(env, null, workspaceId, device.id);
  }
}

async function listMembers(env: Env, workspaceId: string, person?: string) {
  const now = nowIso();
  const rows = await env.DB.prepare(
    `SELECT i.id, i.handle, i.person, i.role, i.board_view,
            (SELECT COUNT(*) FROM identity_sessions s WHERE s.identity_id = i.id AND s.expires_at > ?) AS sessions,
            (SELECT COUNT(*) FROM identity_invites v WHERE v.identity_id = i.id AND v.expires_at > ?) AS invites
       FROM identities i
      WHERE i.workspace_id = ? AND i.person IS NOT NULL ${person === undefined ? "" : "AND i.person = ?"}
      ORDER BY i.person`,
  )
    .bind(now, now, workspaceId, ...(person === undefined ? [] : [person]))
    .all<MemberRow>();
  return rows.results ?? [];
}

function presentMember(row: MemberRow) {
  return {
    person: row.person,
    handle: row.handle,
    role: row.role,
    board_view: row.board_view,
    status: row.sessions > 0 ? "active" : row.invites > 0 ? "invited" : "none",
  };
}

async function requireMember(env: Env, workspaceId: string, person: string): Promise<MemberRow> {
  const [member] = await listMembers(env, workspaceId, person);
  if (!member) throw new TaskError(404, "not_found", "This person has no sign-in yet");
  if (member.role === "owner" || member.role === "admin") {
    throw new TaskError(409, "privileged_member", "Owners and admins sign in with their own token");
  }
  return member;
}

async function createInvite(env: Env, identity: Identity, member: MemberRow) {
  const code = randomToken();
  const expiresAt = inDays(INVITE_DAYS);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM identity_invites WHERE identity_id = ?").bind(member.id),
    env.DB.prepare(
      "INSERT INTO identity_invites (code_hash, identity_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(await sha256Hex(code), member.id, identity.handle, nowIso(), expiresAt),
    auditStmt(env.DB, {
      actor: identity.handle,
      action: "team.invite",
      subject: member.handle,
      workspace_id: identity.workspace_id,
    }),
  ]);
  return { code, expires_at: expiresAt };
}

async function createMember(
  env: Env,
  workspaceId: string,
  person: string,
  view: BoardView,
  actorHandle: string,
): Promise<MemberRow> {
  const known = await env.DB.prepare(
    "SELECT name FROM task_people WHERE workspace_id = ? AND name = ?",
  )
    .bind(workspaceId, person)
    .first();
  if (!known) throw new TaskError(404, "not_found", "Add this person to the team first");
  const identityCap = parseMaxIdentities(env.MAX_IDENTITIES_PER_WORKSPACE);
  if (identityCap > 0) {
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS c FROM identities WHERE workspace_id = ?",
    )
      .bind(workspaceId)
      .first<{ c: number }>();
    if (Number(count?.c ?? 0) >= identityCap) {
      throw new TaskError(429, "identity_limit_reached", "Workspace identity limit reached");
    }
  }
  const slug = person.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "member";
  const taken = await env.DB.prepare("SELECT 1 AS found FROM identities WHERE handle = ?").bind(`@${slug}`).first();
  const handle = taken ? `@${slug}-${crypto.randomUUID().slice(0, 6)}` : `@${slug}`;
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO identities (id, handle, display_name, role, board_view, person, workspace_id, created_at, updated_at)
       VALUES (?, ?, ?, 'builder', ?, ?, ?, ?, ?)`,
    ).bind(newId("idn"), handle, person, view, person, workspaceId, now, now),
    auditStmt(env.DB, {
      actor: actorHandle,
      action: "team.access",
      subject: handle,
      detail: { view },
      workspace_id: workspaceId,
    }),
  ]);
  return requireMember(env, workspaceId, person);
}

async function setAccess(env: Env, identity: Identity, body: Record<string, unknown>) {
  requirePrivileged(identity);
  const ws = identity.workspace_id;
  const person = requiredText(body.person, "person", 40);
  const access = oneOf(body.view, ACCESS_CHOICES, "view");
  const [existing] = await listMembers(env, ws, person);
  const member = existing ? await requireMember(env, ws, person) : null;
  let streamsError = false;
  if (access === "none") {
    if (!member) return { member: null, invite: null };
    const priorActiveAccess = await identityHasActiveAccess(env, ws, member.id);
    const statements = [...revokeAccessStmts(env, member.id, ws)];
    if (priorActiveAccess) {
      statements.push(
        auditStmt(env.DB, {
          actor: identity.handle,
          action: "team.access",
          subject: member.handle,
          detail: { view: access },
          workspace_id: ws,
        }),
      );
    }
    await env.DB.batch(statements);
    try {
      await closeIdentityStreams(env, ws, member.id);
    } catch (error) {
      streamsError = true;
      console.error("failed to close team streams", error);
    }
    const [updated] = await listMembers(env, ws, person);
    return {
      member: updated ? presentMember(updated) : null,
      invite: null,
      ...(streamsError ? { streams_error: true } : {}),
    };
  }
  let current: MemberRow;
  if (member) {
    const now = nowIso();
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE identities SET board_view = ?, updated_at = ? WHERE id = ? AND workspace_id = ?",
      ).bind(access, now, member.id, ws),
      auditStmt(env.DB, {
        actor: identity.handle,
        action: "team.access",
        subject: member.handle,
        detail: { view: access },
        workspace_id: ws,
      }),
    ]);
    try {
      await closeIdentityStreams(env, ws, member.id);
    } catch (error) {
      streamsError = true;
      console.error("failed to close team streams", error);
    }
    current = member;
  } else {
    current = await createMember(env, ws, person, access, identity.handle);
  }
  const invite =
    current.sessions === 0 ? await createInvite(env, identity, current) : null;
  const [updated] = await listMembers(env, ws, person);
  return {
    member: updated ? presentMember(updated) : null,
    invite,
    ...(streamsError ? { streams_error: true } : {}),
  };
}
async function checkInvite(env: Env, body: Record<string, unknown>) {
  const member = await env.DB.prepare(
    `SELECT i.person FROM identity_invites v JOIN identities i ON i.id = v.identity_id
      WHERE v.code_hash = ? AND v.expires_at > ? AND i.role NOT IN ('owner', 'admin')`,
  )
    .bind(await sha256Hex(requiredText(body.code, "code", 200)), nowIso())
    .first<{ person: string | null }>();
  if (!member) throw new TaskError(404, "invite_used", INVITE_USED);
  return { person: member.person };
}

async function acceptInvite(env: Env, body: Record<string, unknown>) {
  const code = requiredText(body.code, "code", 200);
  const invite = await env.DB.prepare(
    "DELETE FROM identity_invites WHERE code_hash = ? AND expires_at > ? RETURNING identity_id",
  )
    .bind(await sha256Hex(code), nowIso())
    .first<{ identity_id: string }>();
  const member = invite
    ? await env.DB.prepare(
        "SELECT handle, workspace_id FROM identities WHERE id = ? AND role NOT IN ('owner', 'admin')",
      )
        .bind(invite.identity_id)
        .first<{ handle: string; workspace_id: string }>()
    : null;
  if (!invite || !member) {
    throw new TaskError(404, "invite_used", INVITE_USED);
  }
  const token = randomToken(SESSION_TOKEN_PREFIX);
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM identity_sessions WHERE expires_at <= ?").bind(now),
    env.DB.prepare(
      "INSERT INTO identity_sessions (token_hash, identity_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
    ).bind(await sha256Hex(token), invite.identity_id, now, inDays(SESSION_DAYS)),
    auditStmt(env.DB, {
      actor: member.handle,
      action: "team.sign_in",
      subject: member.handle,
      workspace_id: member.workspace_id,
    }),
  ]);
  return { token };
}

export const handleMe = (c: Context<AppEnv>) => {
  const { handle, role, board_view, person } = c.get("identity");
  return c.json({ handle, role, board_view, person });
};

export const handleSignOut = (c: Context<AppEnv>) =>
  respond(c, async () => {
    const token = parseBearer(c.req.header("authorization") ?? null);
    if (token) {
      await c.env.DB.prepare("DELETE FROM identity_sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
    }
    return { signed_out: true };
  });

export const handleListTeam = (c: Context<AppEnv>) =>
  respond(c, async () => {
    const identity = c.get("identity");
    requirePrivileged(identity);
    return { members: (await listMembers(c.env, identity.workspace_id)).map(presentMember) };
  });

export const handleSetTeamAccess = (c: Context<AppEnv>) =>
  respondWithBody(c, (body) => setAccess(c.env, c.get("identity"), body));

export const handleCreateSignInLink = (c: Context<AppEnv>) =>
  respondWithBody(c, async (body) => {
    const identity = c.get("identity");
    requirePrivileged(identity);
    const member = await requireMember(
      c.env,
      identity.workspace_id,
      requiredText(body.person, "person", 40),
    );
    return { invite: await createInvite(c.env, c.get("identity"), member) };
  });

export const handleAcceptInvite = (c: Context<AppEnv>) => respondWithBody(c, (body) => acceptInvite(c.env, body));

export const handleCheckInvite = (c: Context<AppEnv>) => respondWithBody(c, (body) => checkInvite(c.env, body));
