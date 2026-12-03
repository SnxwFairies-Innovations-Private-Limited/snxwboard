import type { DurableObjectState } from "@cloudflare/workers-types";
import type { Env, MessageRow, PresenceRow, PresenceStatus } from "./types";
import { PRESENCE_STATUSES } from "./types";
import { PayloadTooLargeError, isRecord, normalizeHandle, nowIso, readCappedBody } from "./http";

const encoder = new TextEncoder();
const DEFAULT_HEARTBEAT_MS = 25_000;
const REPLAY_LIMIT = 500;
const MAX_CLIENTS_PER_HANDLE = 8;
const MAX_BACKLOG = 512;
const WRITE_TIMEOUT_MS = 1_000;
const PRESENCE_STALE_MS = 90_000;

interface QueuedFrame {
  bytes: Uint8Array<ArrayBuffer>;
  seq?: number;
}

interface Client {
  id: string;
  handle: string;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  /** False until the D1 replay has been queued and the `:ok` marker is behind it. */
  ready: boolean;
  pending: QueuedFrame[];
  backlog: number;
  replayedThrough: number;
  dropped: boolean;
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

function messageData(message: MessageRow) {
  return {
    seq: message.seq,
    id: message.id,
    thread_id: message.thread_id,
    card_id: message.card_id,
    from_handle: message.from_handle,
    to_handle: message.to_handle,
    command: message.command,
    body: message.body,
    status: message.status,
    created_at: message.created_at,
  };
}

function isPresenceStatus(value: unknown): value is PresenceStatus {
  return typeof value === "string" && (PRESENCE_STATUSES as readonly string[]).includes(value);
}

function cleanOptional(value: unknown, max = 500): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/**
 * WorkspaceHub owns the live SSE readers and the presence table.
 *
 * D1 is the source of truth for messages. A fresh connection replays unread
 * rows; a reconnect with Last-Event-ID replays newer rows. Live broadcasts are
 * queued per client and written by a bounded, non-blocking pump: a stalled
 * reader is evicted after one write deadline instead of blocking the HTTP
 * request that produced the write.
 */
export class WorkspaceHub {
  private clients = new Map<string, Client>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/broadcast") {
      return this.handleBroadcast(request);
    }
    if (request.method === "GET" && url.pathname === "/stream") {
      return this.handleStream(request, url);
    }
    if (url.pathname === "/presence") {
      if (request.method === "POST") return this.handlePresencePost(request);
      if (request.method === "GET") return this.handlePresenceGet(url);
    }
    if (request.method === "GET" && url.pathname === "/status") {
      return json({
        clients: this.clients.size,
        backlog: [...this.clients.values()].reduce((sum, client) => sum + client.backlog, 0),
        heartbeat_ms: this.heartbeatMs(),
      });
    }
    return json({ error: { code: "not_found", message: "Unknown hub route" } }, 404);
  }

  private heartbeatMs(): number {
    const parsed = Number(this.env.HEARTBEAT_MS ?? DEFAULT_HEARTBEAT_MS);
    if (!Number.isFinite(parsed) || parsed < 10) return DEFAULT_HEARTBEAT_MS;
    return Math.floor(parsed);
  }

  private async handleStream(request: Request, url: URL): Promise<Response> {
    const handle = normalizeHandle(url.searchParams.get("handle"));
    if (!handle) return json({ error: { code: "invalid_handle", message: "handle is required" } }, 400);

    const lastEventIdRaw =
      request.headers.get("last-event-id") ?? url.searchParams.get("lastEventId");
    let lastEventId: number | null = null;
    if (lastEventIdRaw !== null && lastEventIdRaw !== "") {
      const parsed = Number(lastEventIdRaw);
      if (!Number.isInteger(parsed) || parsed < 0) {
        return json(
          { error: { code: "invalid_last_event_id", message: "Last-Event-ID must be a non-negative integer" } },
          400,
        );
      }
      lastEventId = parsed;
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
      writer,
      ready: false,
      pending: [],
      backlog: 0,
      replayedThrough: lastEventId ?? 0,
      dropped: false,
    };
    this.clients.set(client.id, client);
    this.ensureHeartbeat();

    const cleanup = () => {
      if (client.dropped) return;
      client.dropped = true;
      this.clients.delete(client.id);
      try {
        void writer.close().catch(() => undefined);
      } catch {
        // The consumer already went away.
      }
      if (this.clients.size === 0) this.stopHeartbeat();
    };

    request.signal.addEventListener("abort", cleanup);
    void writer.closed.then(cleanup, cleanup);

    this.state.waitUntil(this.replayAndAttach(client, handle, lastEventId));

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
  ): Promise<void> {
    try {
      this.queueWrite(client, encoder.encode("retry: 3000\n\n"));
      let cursor = lastEventId ?? 0;

      for (;;) {
        if (client.dropped) return;
        const page =
          lastEventId === null
            ? await this.env.DB.prepare(
                `SELECT seq, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at
                   FROM messages
                  WHERE to_handle = ? AND status = 'unread' AND seq > ?
                  ORDER BY seq ASC
                  LIMIT ?`,
              )
                .bind(handle, cursor, REPLAY_LIMIT)
                .all<MessageRow>()
            : await this.env.DB.prepare(
                `SELECT seq, id, thread_id, card_id, from_handle, to_handle, command, body, status, created_at, updated_at
                   FROM messages
                  WHERE to_handle = ? AND seq > ?
                  ORDER BY seq ASC
                  LIMIT ?`,
              )
                .bind(handle, cursor, REPLAY_LIMIT)
                .all<MessageRow>();

        const rows = page.results ?? [];
        for (const message of rows) {
          if (client.dropped) return;
          this.queueWrite(client, sseFrame("message", messageData(message), message.seq));
          cursor = message.seq;
        }
        client.replayedThrough = cursor;
        if (rows.length < REPLAY_LIMIT) break;
        await this.pace(client);
      }

      if (client.dropped) return;
      this.queueWrite(client, encoder.encode(":ok\n\n"));

      // From here on live frames go to the writer directly. Frames that arrived
      // while the replay was in flight are flushed in order, skipping message
      // frames already covered by the replay cursor.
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

  /** Waits for the writer to drain, or evicts a reader that stopped consuming. */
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

  /**
   * Queue a frame without awaiting it. The writer preserves order; the deadline
   * evicts a client whose socket has stopped draining so one browser tab cannot
   * block the Durable Object.
   */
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
      // Already closed.
    }
    if (this.clients.size === 0) this.stopHeartbeat();
  }

  private async handleBroadcast(request: Request): Promise<Response> {
    let raw: Uint8Array<ArrayBuffer>;
    try {
      raw = await readCappedBody(request, 2 * 1024 * 1024);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        return json({ error: { code: "payload_too_large", message: "Broadcast body too large" } }, 413);
      }
      return json({ error: { code: "bad_body", message: "Could not read body" } }, 400);
    }
    let body: { event?: unknown; data?: unknown };
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
      if (!isRecord(parsed)) throw new Error("not object");
      body = parsed as { event?: unknown; data?: unknown };
    } catch {
      return json({ error: { code: "invalid_json", message: "Body must be JSON" } }, 400);
    }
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

    let delivered = 0;
    for (const client of [...this.clients.values()]) {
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
    let raw: Uint8Array<ArrayBuffer>;
    try {
      raw = await readCappedBody(request, 64 * 1024);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        return json({ error: { code: "payload_too_large", message: "Presence body too large" } }, 413);
      }
      return json({ error: { code: "bad_body", message: "Could not read body" } }, 400);
    }
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
      if (!isRecord(parsed)) throw new Error("not object");
      body = parsed;
    } catch {
      return json({ error: { code: "invalid_json", message: "Body must be JSON" } }, 400);
    }

    const handle = normalizeHandle(body.handle);
    if (!handle) return json({ error: { code: "invalid_handle", message: "handle is required" } }, 400);
    if (!isPresenceStatus(body.status)) {
      return json({ error: { code: "invalid_status", message: "status is not a known presence state" } }, 400);
    }
    const machineId = cleanOptional(body.machine_id, 200);
    if (!machineId) {
      return json({ error: { code: "invalid_machine_id", message: "machine_id is required" } }, 400);
    }

    const record: PresenceRow = {
      handle,
      machine_id: machineId,
      status: body.status,
      repo: cleanOptional(body.repo),
      branch: cleanOptional(body.branch),
      active_card_id: cleanOptional(body.active_card_id),
      updated_at: nowIso(),
    };

    await this.state.storage.put(`presence:${handle}`, record);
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
    for (const client of [...this.clients.values()]) {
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
