import type { DurableObjectState } from "@cloudflare/workers-types";
import type { Env, MessageRow, PresenceRow, PresenceStatus } from "./types";
import { PRESENCE_STATUSES } from "./types";
import { messagePayload } from "./core";
import { normalizeHandle, nowIso, optionalString, readCappedJsonRecord } from "./http";

const encoder = new TextEncoder();
const DEFAULT_HEARTBEAT_MS = 25_000;
const REPLAY_LIMIT = 500;
const MAX_CLIENTS_PER_HANDLE = 8;
const MAX_BACKLOG = 512;
const WRITE_TIMEOUT_MS = 1_000;
const PRESENCE_STALE_MS = 120_000;
const PRESENCE_WRITE_INTERVAL_MS = 60_000;
const WS_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SSE_MAX_LIFETIME_MS = 5 * 60 * 1000;
const WS_RATE_WINDOW_MS = 60_000;
const MAX_WS_CONNECTIONS_PER_WINDOW = 20;

interface QueuedFrame {
  bytes: Uint8Array<ArrayBuffer>;
  seq?: number;
}

interface Client {
  id: string;
  handle: string;
  tasksOnly: boolean;
  deviceId: string | null;
  identityId: string | null;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  ready: boolean;
  pending: QueuedFrame[];
  backlog: number;
  replayedThrough: number;
  dropped: boolean;
}

interface SocketAttachment {
  handle: string;
  tasksOnly: boolean;
  deviceId: string | null;
  identityId: string | null;
  workspaceId: string;
  connectedAt: number;
}

interface ExtendedState {
  setWebSocketAutoResponse?: (pair: unknown) => void;
  acceptWebSocket?: (ws: WebSocket, tags?: string[]) => void;
  getWebSockets?: (tag?: string) => WebSocket[];
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function sseFrame(event: string, data: unknown, id?: number | string): Uint8Array<ArrayBuffer> {
  let frame = "";
  if (id !== undefined) frame += `id: ${id}\n`;
  frame += `event: ${event}\n`;
  frame += `data: ${JSON.stringify(data)}\n\n`;
  return encoder.encode(frame) as Uint8Array<ArrayBuffer>;
}

function isPresenceStatus(value: unknown): value is PresenceStatus {
  return typeof value === "string" && (PRESENCE_STATUSES as readonly string[]).includes(value);
}

function parseLastEventId(raw: string | null): number | null | "invalid" {
  if (raw === null || raw === "") return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) return "invalid";
  return parsed;
}

export class WorkspaceHub {
  private clients = new Map<string, Client>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private readonly stateExt: DurableObjectState & ExtendedState;
  private readonly presenceWrites = new Map<string, { at: number; signature: string }>();
  private readonly consumedTickets = new Map<string, number>();
  private readonly wsConnectionHits = new Map<string, number[]>();
  private readonly replaying = new Set<unknown>();
  private readonly replayBuffers = new Map<unknown, Array<{ frame: string; seq?: number }>>();

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {
    this.stateExt = state as DurableObjectState & ExtendedState;
    const pairCtor = (
      globalThis as unknown as { WebSocketRequestResponsePair?: new (request: string, response: string) => unknown }
    ).WebSocketRequestResponsePair;
    if (typeof this.stateExt.setWebSocketAutoResponse === "function" && typeof pairCtor === "function") {
      try {
        this.stateExt.setWebSocketAutoResponse(new pairCtor("ping", "pong"));
      } catch {
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const upgrade = (request.headers.get("upgrade") ?? "").trim().toLowerCase() === "websocket";

    if (request.method === "POST" && url.pathname === "/broadcast") {
      return this.handleBroadcast(request);
    }
    if (request.method === "GET" && (url.pathname === "/ws" || (url.pathname === "/stream" && upgrade))) {
      if (!upgrade) return json({ error: { code: "upgrade_required", message: "WebSocket upgrade required" } }, 400);
      return this.handleWebSocket(request, url);
    }
    if (request.method === "GET" && url.pathname === "/stream") {
      return this.handleStream(request, url);
    }
    if (request.method === "DELETE" && url.pathname === "/streams") {
      const handle = url.searchParams.get("handle");
      const deviceId = url.searchParams.get("device_id");
      const identityId = url.searchParams.get("identity_id");
      let closed = 0;
      const matches = [...this.clients.values()].filter((client) => {
        if (handle && client.handle !== handle) return false;
        if (deviceId && client.deviceId !== deviceId) return false;
        if (identityId && client.identityId !== identityId) return false;
        return true;
      });
      for (const client of matches) {
        this.dropClient(client, "access changed");
        closed += 1;
      }
      for (const ws of this.stateExt.getWebSockets?.() ?? []) {
        const attachment = this.socketAttachment(ws);
        if (!attachment) continue;
        if (handle && attachment.handle !== handle) continue;
        if (deviceId && attachment.deviceId !== deviceId) continue;
        if (identityId && attachment.identityId !== identityId) continue;
        try {
          ws.close(4001, "access changed");
          closed += 1;
        } catch {
        }
      }
      return json({ closed });
    }
    if (url.pathname === "/presence") {
      if (request.method === "POST") return this.handlePresencePost(request);
      if (request.method === "GET") return this.handlePresenceGet(url);
    }
    if (request.method === "GET" && url.pathname === "/status") {
      return json({
        clients: this.clients.size,
        websockets: this.stateExt.getWebSockets?.().length ?? 0,
        backlog: [...this.clients.values()].reduce((sum, client) => sum + client.backlog, 0),
        heartbeat_ms: this.heartbeatMs(),
      });
    }
    return json({ error: { code: "not_found", message: "Unknown hub route" } }, 404);
  }

  private socketAttachment(ws: unknown): SocketAttachment | null {
    const socket = ws as { deserializeAttachment?: () => unknown };
    if (typeof socket.deserializeAttachment !== "function") return null;
    try {
      const value = socket.deserializeAttachment();
      if (!value || typeof value !== "object") return null;
      const record = value as Record<string, unknown>;
      if (typeof record.handle !== "string") return null;
      return {
        handle: record.handle,
        tasksOnly: record.tasksOnly === true,
        deviceId: typeof record.deviceId === "string" ? record.deviceId : null,
        identityId: typeof record.identityId === "string" ? record.identityId : null,
        workspaceId: typeof record.workspaceId === "string" ? record.workspaceId : "workspace",
        connectedAt: typeof record.connectedAt === "number" ? record.connectedAt : 0,
      };
    } catch {
      return null;
    }
  }

  private workspaceFor(url: URL): string {
    return url.searchParams.get("workspace_id")?.trim() || this.env.WORKSPACE_ID?.trim() || "workspace";
  }

  private async handleWebSocket(request: Request, url: URL): Promise<Response> {
    const handle = normalizeHandle(url.searchParams.get("handle"));
    if (!handle) return json({ error: { code: "invalid_handle", message: "handle is required" } }, 400);
    const lastEventId = parseLastEventId(
      request.headers.get("last-event-id") ?? url.searchParams.get("lastEventId"),
    );
    if (lastEventId === "invalid") {
      return json(
        { error: { code: "invalid_last_event_id", message: "Last-Event-ID must be a non-negative integer" } },
        400,
      );
    }
    const tasksOnly = url.searchParams.get("tasks_only") === "1";
    const deviceId = optionalString(url.searchParams.get("device_id"), 120);
    const identityId = optionalString(url.searchParams.get("identity_id"), 120);
    const workspaceId = this.workspaceFor(url);
    const nowMs = Date.now();
    const clientAddress = url.searchParams.get("client_ip")?.trim() || "unknown";
    const rateKeys = [`handle:${handle}`, `ip:${clientAddress}`];
    for (const key of rateKeys) {
      const recent = (this.wsConnectionHits.get(key) ?? []).filter((at) => at > nowMs - WS_RATE_WINDOW_MS);
      if (recent.length >= MAX_WS_CONNECTIONS_PER_WINDOW) {
        const retryAfter = Math.max(1, Math.ceil((recent[0]! + WS_RATE_WINDOW_MS - nowMs) / 1000));
        return new Response(
          JSON.stringify({ error: { code: "rate_limited", message: "Too many WebSocket connection attempts" } }),
          {
            status: 429,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              "retry-after": String(retryAfter),
            },
          },
        );
      }
    }
    for (const key of rateKeys) {
      const recent = (this.wsConnectionHits.get(key) ?? []).filter((at) => at > nowMs - WS_RATE_WINDOW_MS);
      recent.push(nowMs);
      this.wsConnectionHits.set(key, recent);
    }

    const jti = url.searchParams.get("jti");
    const expRaw = url.searchParams.get("exp");
    if (jti || expRaw) {
      for (const [key, expiresAt] of this.consumedTickets) {
        if (expiresAt <= nowMs) this.consumedTickets.delete(key);
      }
      const expSeconds = expRaw ? Number(expRaw) : NaN;
      if (!jti || !Number.isInteger(expSeconds) || expSeconds * 1000 <= nowMs) {
        return json({ error: { code: "ticket_expired", message: "WebSocket ticket is invalid or expired" } }, 401);
      }
      if (this.consumedTickets.has(jti)) {
        return json({ error: { code: "ticket_reused", message: "WebSocket ticket has already been used" } }, 401);
      }
      const storedExpiry = await this.state.storage.get<number>(`ws_jti:${jti}`);
      if (typeof storedExpiry === "number" && storedExpiry > nowMs) {
        this.consumedTickets.set(jti, storedExpiry);
        return json({ error: { code: "ticket_reused", message: "WebSocket ticket has already been used" } }, 401);
      }
      if (typeof storedExpiry === "number") {
        await this.state.storage.delete(`ws_jti:${jti}`);
      }
      await this.state.storage.put(`ws_jti:${jti}`, expSeconds * 1000);
      this.consumedTickets.set(jti, expSeconds * 1000);
      const storedTickets = await this.state.storage.list<number>({ prefix: "ws_jti:" });
      for (const [key, expiresAt] of storedTickets) {
        if (expiresAt <= nowMs) await this.state.storage.delete(key);
      }
    }

    if (typeof WebSocketPair === "undefined") {
      return json({ error: { code: "websocket_unavailable", message: "WebSocket runtime unavailable" } }, 503);
    }
    const existing = (this.stateExt.getWebSockets?.(`handle:${handle}`) ?? []).length;
    if (existing >= MAX_CLIENTS_PER_HANDLE) {
      return json(
        { error: { code: "too_many_streams", message: "Too many concurrent streams for this handle" } },
        429,
      );
    }

    const pair = new WebSocketPair();
    const client = pair[0] as unknown as WebSocket;
    const server = pair[1] as unknown as WebSocket;
    const tags = [`handle:${handle}`, ...(deviceId ? [`device:${deviceId}`] : []), tasksOnly ? "tasks" : "full"];
    if (typeof this.stateExt.acceptWebSocket !== "function") {
      return json({ error: { code: "websocket_unavailable", message: "Hibernatable WebSockets unavailable" } }, 503);
    }
    this.stateExt.acceptWebSocket(server, tags);
    (
      server as unknown as { serializeAttachment?: (value: unknown) => void }
    ).serializeAttachment?.({
      handle,
      tasksOnly,
      deviceId,
      identityId,
      workspaceId,
      connectedAt: nowMs,
    } satisfies SocketAttachment);

    let cursor = lastEventId ?? 0;
    this.replaying.add(server);
    this.replayBuffers.set(server, []);
    try {
      if (!tasksOnly) {
        for (;;) {
          const page =
            lastEventId === null
              ? await this.env.DB.prepare(
                  `SELECT seq, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at
                     FROM messages
                    WHERE workspace_id = ? AND to_handle = ? AND status = 'unread' AND seq > ?
                    ORDER BY seq ASC
                    LIMIT ?`,
                )
                  .bind(workspaceId, handle, cursor, REPLAY_LIMIT)
                  .all<MessageRow>()
              : await this.env.DB.prepare(
                  `SELECT seq, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at
                     FROM messages
                    WHERE workspace_id = ? AND to_handle = ? AND seq > ?
                    ORDER BY seq ASC
                    LIMIT ?`,
                )
                  .bind(workspaceId, handle, cursor, REPLAY_LIMIT)
                  .all<MessageRow>();
          const rows = page.results ?? [];
          for (const message of rows) {
            server.send(
              JSON.stringify({ event: "message", id: message.seq, data: messagePayload(message) }),
            );
            cursor = message.seq;
          }
          if (rows.length < REPLAY_LIMIT) break;
        }
      }
      server.send(JSON.stringify({ event: "ready", replayed_through: cursor }));
      this.replaying.delete(server);
      const buffered = this.replayBuffers.get(server) ?? [];
      this.replayBuffers.delete(server);
      const sentSeqs = new Set<number>();
      for (const item of buffered) {
        if (typeof item.seq === "number") {
          if (item.seq <= cursor || sentSeqs.has(item.seq)) continue;
          sentSeqs.add(item.seq);
        }
        try {
          server.send(item.frame);
        } catch {
        }
      }
    } catch {
      this.replaying.delete(server);
      this.replayBuffers.delete(server);
      try {
        server.close(1011, "replay failed");
      } catch {
      }
      return json({ error: { code: "replay_failed", message: "Failed to replay inbox" } }, 500);
    }
    try {
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    } catch {
      const fallback = {
        status: 101,
        ok: false,
        headers: new Headers(),
        webSocket: client,
        body: null,
      };
      return fallback as unknown as Response;
    }
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const attachment = this.socketAttachment(ws);
    if (attachment && attachment.connectedAt > 0 && Date.now() - attachment.connectedAt > WS_MAX_LIFETIME_MS) {
      try {
        ws.close(4002, "session expired");
      } catch {
      }
      return;
    }
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    if (text === "ping") {
      try {
        ws.send("pong");
      } catch {
      }
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean?: boolean): void {
    try {
      ws.close(code, reason);
    } catch {
    }
  }

  webSocketError(ws: WebSocket, _error: unknown): void {
    try {
      ws.close(1011, "socket error");
    } catch {
    }
  }

  private heartbeatMs(): number {
    const parsed = Number(this.env.HEARTBEAT_MS ?? DEFAULT_HEARTBEAT_MS);
    if (!Number.isFinite(parsed) || parsed < 10) return DEFAULT_HEARTBEAT_MS;
    return Math.floor(parsed);
  }

  private sseMaxLifetimeMs(): number {
    const raw = this.env.SSE_MAX_LIFETIME_MS?.trim();
    if (raw === undefined || raw === "") return DEFAULT_SSE_MAX_LIFETIME_MS;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_SSE_MAX_LIFETIME_MS;
    return Math.floor(parsed);
  }

  private async handleStream(request: Request, url: URL): Promise<Response> {
    const handle = normalizeHandle(url.searchParams.get("handle"));
    if (!handle) return json({ error: { code: "invalid_handle", message: "handle is required" } }, 400);

    const lastEventId = parseLastEventId(
      request.headers.get("last-event-id") ?? url.searchParams.get("lastEventId"),
    );
    if (lastEventId === "invalid") {
      return json(
        { error: { code: "invalid_last_event_id", message: "Last-Event-ID must be a non-negative integer" } },
        400,
      );
    }

    let sameHandle = 0;
    for (const client of this.clients.values()) {
      if (client.handle === handle) sameHandle += 1;
    }
    if (sameHandle >= MAX_CLIENTS_PER_HANDLE) {
      return json(
        { error: { code: "too_many_streams", message: "Too many concurrent streams for this handle" } },
        429,
      );
    }

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const client: Client = {
      id: crypto.randomUUID(),
      handle,
      tasksOnly: url.searchParams.get("tasks_only") === "1",
      deviceId: optionalString(url.searchParams.get("device_id"), 120),
      identityId: optionalString(url.searchParams.get("identity_id"), 120),
      writer,
      ready: false,
      pending: [],
      backlog: 0,
      replayedThrough: lastEventId ?? 0,
      dropped: false,
    };
    this.clients.set(client.id, client);
    this.ensureHeartbeat();

    let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (lifetimeTimer !== undefined) {
        clearTimeout(lifetimeTimer);
        lifetimeTimer = undefined;
      }
      if (client.dropped) return;
      client.dropped = true;
      this.clients.delete(client.id);
      try {
        void writer.close().catch(() => undefined);
      } catch {
      }
      if (this.clients.size === 0) this.stopHeartbeat();
    };

    request.signal.addEventListener("abort", cleanup);
    void writer.closed.then(cleanup, cleanup);
    lifetimeTimer = setTimeout(cleanup, this.sseMaxLifetimeMs());

    const workspaceId = this.workspaceFor(url);
    this.state.waitUntil(this.replayAndAttach(client, handle, lastEventId, workspaceId));

    return new Response(readable, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  }

  private async replayAndAttach(
    client: Client,
    handle: string,
    lastEventId: number | null,
    workspaceId: string,
  ): Promise<void> {
    try {
      this.queueWrite(client, encoder.encode("retry: 3000\n\n"));
      let cursor = lastEventId ?? 0;

      while (!client.tasksOnly) {
        if (client.dropped) return;
        const page =
          lastEventId === null
            ? await this.env.DB.prepare(
                `SELECT seq, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at
                   FROM messages
                  WHERE workspace_id = ? AND to_handle = ? AND status = 'unread' AND seq > ?
                  ORDER BY seq ASC
                  LIMIT ?`,
              )
                .bind(workspaceId, handle, cursor, REPLAY_LIMIT)
                .all<MessageRow>()
            : await this.env.DB.prepare(
                `SELECT seq, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at
                   FROM messages
                  WHERE workspace_id = ? AND to_handle = ? AND seq > ?
                  ORDER BY seq ASC
                  LIMIT ?`,
              )
                .bind(workspaceId, handle, cursor, REPLAY_LIMIT)
                .all<MessageRow>();

        const rows = page.results ?? [];
        for (const message of rows) {
          if (client.dropped) return;
          this.queueWrite(client, sseFrame("message", messagePayload(message), message.seq));
          cursor = message.seq;
        }
        client.replayedThrough = cursor;
        if (rows.length < REPLAY_LIMIT) break;
        await this.pace(client);
      }

      if (client.dropped) return;
      this.queueWrite(client, encoder.encode(":ok\n\n"));

      client.ready = true;
      const pending = client.pending.splice(0);
      for (const frame of pending) {
        if (frame.seq !== undefined && frame.seq <= client.replayedThrough) continue;
        this.queueWrite(client, frame.bytes);
      }
    } catch {
      this.dropClient(client, "replay failed");
    }
  }

  private async pace(client: Client): Promise<void> {
    if (client.backlog <= 64) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("slow consumer")), WRITE_TIMEOUT_MS);
    });
    try {
      await Promise.race([client.writer.ready, timeout]);
    } catch {
      this.dropClient(client, "slow consumer");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private queueWrite(client: Client, bytes: Uint8Array<ArrayBuffer>): void {
    if (client.dropped) return;
    if (client.backlog >= MAX_BACKLOG) {
      this.dropClient(client, "backlog overflow");
      return;
    }

    client.backlog += 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("slow consumer")), WRITE_TIMEOUT_MS);
    });

    void Promise.race([client.writer.write(bytes), timeout])
      .then(() => {
        client.backlog -= 1;
      })
      .catch(() => {
        client.backlog -= 1;
        this.dropClient(client, "write failed");
      })
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
  }

  private dropClient(client: Client, reason: string): void {
    if (client.dropped) return;
    client.dropped = true;
    this.clients.delete(client.id);
    try {
      void client.writer.abort(new Error(reason)).catch(() => undefined);
    } catch {
    }
    if (this.clients.size === 0) this.stopHeartbeat();
  }

  private sendToWebSockets(event: string, data: unknown, seq?: number): number {
    const frame = JSON.stringify({
      event,
      ...(seq === undefined ? {} : { id: seq }),
      data,
    });
    let delivered = 0;
    const nowMs = Date.now();
    for (const ws of this.stateExt.getWebSockets?.() ?? []) {
      const attachment = this.socketAttachment(ws);
      if (!attachment) continue;
      if (attachment.connectedAt > 0 && nowMs - attachment.connectedAt > WS_MAX_LIFETIME_MS) {
        try {
          ws.close(4002, "session expired");
        } catch {
        }
        continue;
      }
      if (attachment.tasksOnly && event !== "company_tasks") continue;
      if (event === "message") {
        const to = (data as { to_handle?: unknown } | null)?.to_handle;
        if (typeof to !== "string" || to !== attachment.handle) continue;
      }
      if (this.replaying.has(ws)) {
        const buffer = this.replayBuffers.get(ws);
        if (buffer) {
          if (buffer.length >= MAX_BACKLOG) {
            try {
              ws.close(1011, "replay backlog overflow");
            } catch {
            }
            this.replaying.delete(ws);
            this.replayBuffers.delete(ws);
            continue;
          }
          buffer.push({ frame, seq });
        }
        continue;
      }
      try {
        ws.send(frame);
        delivered += 1;
      } catch {
      }
    }
    return delivered;
  }

  private async handleBroadcast(request: Request): Promise<Response> {
    const parsed = await readCappedJsonRecord(request, 2 * 1024 * 1024);
    if (!parsed.ok) {
      return json({ error: { code: parsed.code, message: parsed.message } }, parsed.status);
    }
    const body = parsed.value;
    if (typeof body.event !== "string" || !body.event || /[\r\n]/.test(body.event)) {
      return json({ error: { code: "invalid_event", message: "event is required" } }, 400);
    }

    const event = body.event;
    const data = body.data;
    const seq =
      event === "message" && typeof (data as { seq?: unknown })?.seq === "number"
        ? (data as { seq: number }).seq
        : undefined;
    const bytes = sseFrame(event, data, seq);

    let delivered = this.sendToWebSockets(event, data, seq);
    for (const client of [...this.clients.values()]) {
      if (client.tasksOnly && event !== "company_tasks") continue;
      if (event === "message") {
        const to = (data as { to_handle?: unknown } | null)?.to_handle;
        if (typeof to !== "string" || to !== client.handle) continue;
      }
      this.deliver(client, bytes, seq);
      if (!client.dropped) delivered += 1;
    }
    return json({ delivered });
  }

  private deliver(client: Client, bytes: Uint8Array<ArrayBuffer>, seq: number | undefined): void {
    if (client.dropped) return;
    if (typeof seq === "number" && seq <= client.replayedThrough) return;

    if (!client.ready) {
      if (client.pending.length >= MAX_BACKLOG) {
        this.dropClient(client, "pending overflow");
        return;
      }
      client.pending.push({ bytes, seq });
      return;
    }
    this.queueWrite(client, bytes);
  }

  private async handlePresencePost(request: Request): Promise<Response> {
    const parsed = await readCappedJsonRecord(request, 64 * 1024);
    if (!parsed.ok) {
      return json({ error: { code: parsed.code, message: parsed.message } }, parsed.status);
    }
    const body = parsed.value;

    const handle = normalizeHandle(body.handle);
    if (!handle) return json({ error: { code: "invalid_handle", message: "handle is required" } }, 400);
    if (!isPresenceStatus(body.status)) {
      return json({ error: { code: "invalid_status", message: "status is not a known presence state" } }, 400);
    }
    const machineId = optionalString(body.machine_id, 200);
    if (!machineId) return json({ error: { code: "invalid_machine_id", message: "machine_id is required" } }, 400);

    const connectedAgents = Array.isArray(body.connected_agents)
      ? body.connected_agents
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.trim().toLowerCase())
          .filter((value) => /^[a-z0-9][a-z0-9._-]{0,39}$/.test(value))
          .filter((value, index, list) => list.indexOf(value) === index)
          .slice(0, 16)
      : undefined;

    const record: PresenceRow = {
      handle,
      machine_id: machineId,
      status: body.status,
      repo: optionalString(body.repo, 500),
      branch: optionalString(body.branch, 500),
      active_card_id: optionalString(body.active_card_id, 200),
      updated_at: nowIso(),
      ...(connectedAgents ? { connected_agents: connectedAgents } : {}),
    };

    const signature = JSON.stringify([
      record.machine_id,
      record.status,
      record.repo,
      record.branch,
      record.active_card_id,
      record.connected_agents ?? null,
    ]);
    const nowMs = Date.now();
    let previous = this.presenceWrites.get(handle);
    if (!previous) {
      const existing = await this.state.storage.get<PresenceRow>(`presence:${handle}`);
      if (existing && typeof existing.updated_at === "string") {
        const existingSignature = JSON.stringify([
          existing.machine_id,
          existing.status,
          existing.repo ?? null,
          existing.branch ?? null,
          existing.active_card_id ?? null,
          existing.connected_agents ?? null,
        ]);
        const existingAt = Date.parse(existing.updated_at);
        if (Number.isFinite(existingAt)) {
          previous = { at: existingAt, signature: existingSignature };
          this.presenceWrites.set(handle, previous);
        }
      }
    }
    if (!previous || previous.signature !== signature || nowMs - previous.at >= PRESENCE_WRITE_INTERVAL_MS) {
      await this.state.storage.put(`presence:${handle}`, record);
      this.presenceWrites.set(handle, { at: nowMs, signature });
    }
    this.broadcastLocal("presence", record);
    return json({ presence: record });
  }

  private async handlePresenceGet(url: URL): Promise<Response> {
    const filter = url.searchParams.get("handle");
    const handle = filter ? normalizeHandle(filter) : null;
    if (filter && !handle) {
      return json({ error: { code: "invalid_handle", message: "handle is invalid" } }, 400);
    }

    const stored = await this.state.storage.list({ prefix: "presence:" });
    const now = Date.now();
    const presence: PresenceRow[] = [];
    for (const value of stored.values()) {
      if (value && typeof value === "object" && "handle" in value) {
        const row = value as PresenceRow;
        if (handle && row.handle !== handle) continue;
        const age = now - Date.parse(row.updated_at);
        const stale = Number.isFinite(age) && age > PRESENCE_STALE_MS;
        presence.push(stale && row.status !== "offline" ? { ...row, status: "offline", stale: true } : row);
      }
    }
    presence.sort((a, b) => a.handle.localeCompare(b.handle));
    return json({ presence });
  }

  private broadcastLocal(event: string, data: unknown): void {
    const bytes = sseFrame(event, data);
    this.sendToWebSockets(event, data);
    for (const client of [...this.clients.values()]) {
      if (client.tasksOnly) continue;
      this.deliver(client, bytes, undefined);
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeat !== null) return;
    this.heartbeat = setInterval(() => {
      const comment = encoder.encode(":\n\n") as Uint8Array<ArrayBuffer>;
      for (const client of [...this.clients.values()]) {
        if (!client.ready) continue;
        this.queueWrite(client, comment);
      }
    }, this.heartbeatMs());
  }

  private stopHeartbeat(): void {
    if (this.heartbeat === null) return;
    clearInterval(this.heartbeat);
    this.heartbeat = null;
  }
}
