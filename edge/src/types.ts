import type { D1Database, DurableObjectNamespace } from "@cloudflare/workers-types";

export type Role = "owner" | "admin" | "builder" | "observer";

export interface Identity {
  id: string;
  handle: string;
  email: string | null;
  role: Role;
  machine_id: string | null;
}

export interface Env {
  DB: D1Database;
  WORKSPACE_HUB: DurableObjectNamespace;
  OPS_INGEST_SECRET?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  WORKSPACE_ID?: string;
  HEARTBEAT_MS?: string;
  CORS_ALLOWED_ORIGINS?: string;
  MAX_NEEDS_YOU?: string;
}

export interface AppVars {
  identity: Identity;
}

export type AppEnv = {
  Bindings: Env;
  Variables: AppVars;
};

export interface MessageRow {
  seq: number;
  id: string;
  thread_id: string | null;
  card_id: string | null;
  from_handle: string;
  to_handle: string;
  command: string | null;
  body: string;
  status: "unread" | "claimed" | "done";
  created_at: string;
  updated_at: string;
}

export interface CardRow {
  id: string;
  title: string;
  description: string | null;
  status: CardStatus;
  assignee: string | null;
  lease_agent: string | null;
  lease_expires_at: string | null;
  snoozed_until: string | null;
  revision_token: string;
  version: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  blocked_by?: string[];
}

export type CardStatus =
  | "triage"
  | "todo"
  | "ready"
  | "running"
  | "blocked"
  | "review"
  | "done";

export interface StandardRow {
  id: string;
  title: string;
  body: string;
  tags: string;
  status: "active" | "archived";
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ScheduleRow {
  id: string;
  name: string | null;
  cron: string;
  from_handle: string;
  to_handle: string;
  command: string | null;
  body: string;
  enabled: number;
  next_run_at: string | null;
  last_run_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export type PresenceStatus = "online" | "running" | "waiting_for_you" | "offline";

export interface PresenceRow {
  handle: string;
  machine_id: string;
  status: PresenceStatus;
  repo: string | null;
  branch: string | null;
  active_card_id: string | null;
  updated_at: string;
  stale?: boolean;
}

export const CARD_STATUSES: readonly CardStatus[] = [
  "triage",
  "todo",
  "ready",
  "running",
  "blocked",
  "review",
  "done",
];

export const PRESENCE_STATUSES: readonly PresenceStatus[] = [
  "online",
  "running",
  "waiting_for_you",
  "offline",
];

export const ROLES: readonly Role[] = ["owner", "admin", "builder", "observer"];
