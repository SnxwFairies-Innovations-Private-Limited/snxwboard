import { afterEach, describe, expect, it } from "vitest";
import { app } from "../src/index";
import { WorkspaceHub } from "../src/hub";
import { SESSION_COOKIE_NAME, signCookieValue } from "../src/auth";
import {
  call,
  createTestContext,
  installFakeWebSocketPair,
  seedIdentity,
  type FakeWebSocket,
} from "./harness";

const originalPair = (globalThis as unknown as { WebSocketRequestResponsePair?: unknown })
  .WebSocketRequestResponsePair;

class FakeRequestResponsePair {
  constructor(
    readonly request: string,
    readonly response: string,
  ) {}
}

function parseFrames(socket: FakeWebSocket): Array<Record<string, unknown>> {
  return socket.sent
    .filter((item): item is string => typeof item === "string" && item !== "pong")
    .map((item) => JSON.parse(item) as Record<string, unknown>);
}

afterEach(() => {
  (globalThis as unknown as { WebSocketRequestResponsePair?: unknown }).WebSocketRequestResponsePair =
    originalPair;
});

describe("hibernatable WebSockets on WorkspaceHub", () => {
  it("replays workspace messages, broadcasts, handles ping, and closes sockets on revoke filters", async () => {
    (globalThis as unknown as { WebSocketRequestResponsePair?: unknown }).WebSocketRequestResponsePair =
      FakeRequestResponsePair;
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const now = new Date().toISOString();
      const insertMessage = ctx.db.db.prepare(
        `INSERT INTO messages (workspace_id, id, from_handle, to_handle, body, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'unread', ?, ?)`,
      );
      insertMessage.run("workspace", "msg_a1", "@owner", "@agent", "first-replay", now, now);
      insertMessage.run("workspace", "msg_a2", "@owner", "@agent", "second-replay", now, now);
      insertMessage.run("other-ws", "msg_b1", "@owner", "@agent", "cross-workspace-replay", now, now);

      expect(ctx.state.webSocketAutoResponse).toMatchObject({ request: "ping", response: "pong" });

      const upgrade = await ctx.hub.fetch(
        new Request("https://workspace-hub/ws?handle=@agent&workspace_id=workspace", {
          headers: { upgrade: "websocket" },
        }),
      );
      expect(upgrade.status).toBe(101);
      expect(ctx.state.sockets).toHaveLength(1);
      const server = ctx.state.sockets[0] as FakeWebSocket;
      expect(server.attachment).toMatchObject({
        handle: "@agent",
        tasksOnly: false,
        deviceId: null,
        workspaceId: "workspace",
      });

      const replayFrames = parseFrames(server);
      const messageFrames = replayFrames.filter((frame) => frame.event === "message");
      expect(messageFrames).toHaveLength(2);
      expect(JSON.stringify(messageFrames)).toContain("first-replay");
      expect(JSON.stringify(messageFrames)).toContain("second-replay");
      expect(JSON.stringify(messageFrames)).not.toContain("cross-workspace-replay");
      expect(replayFrames[replayFrames.length - 1]).toMatchObject({ event: "ready" });

      ctx.hub.webSocketMessage(server as unknown as WebSocket, "ping");
      expect(server.sent[server.sent.length - 1]).toBe("pong");

      const beforeBroadcast = server.sent.length;
      const broadcast = await ctx.hub.fetch(
        new Request("https://workspace-hub/broadcast", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            event: "message",
            data: { seq: 999, id: "msg_live", to_handle: "@agent", body: "live-message" },
          }),
        }),
      );
      expect(broadcast.status).toBe(200);
      expect(server.sent.length).toBe(beforeBroadcast + 1);
      expect(server.sent[server.sent.length - 1]).toContain("live-message");

      const otherTarget = await ctx.hub.fetch(
        new Request("https://workspace-hub/broadcast", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            event: "message",
            data: { seq: 1000, id: "msg_other", to_handle: "@someone-else", body: "not-for-agent" },
          }),
        }),
      );
      expect(otherTarget.status).toBe(200);
      expect(server.sent.length).toBe(beforeBroadcast + 1);

      const cardBroadcast = await ctx.hub.fetch(
        new Request("https://workspace-hub/broadcast", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "card", data: { id: "card_live", title: "Live card" } }),
        }),
      );
      expect(cardBroadcast.status).toBe(200);
      expect(server.sent[server.sent.length - 1]).toContain("card_live");

      const tasksUpgrade = await ctx.hub.fetch(
        new Request("https://workspace-hub/ws?handle=@agent&tasks_only=1&workspace_id=workspace", {
          headers: { upgrade: "websocket" },
        }),
      );
      expect(tasksUpgrade.status).toBe(101);
      const tasksSocket = ctx.state.sockets[1] as FakeWebSocket;
      expect(parseFrames(tasksSocket).filter((frame) => frame.event === "message")).toHaveLength(0);

      const beforeTasks = tasksSocket.sent.length;
      await ctx.hub.fetch(
        new Request("https://workspace-hub/broadcast", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "card", data: { id: "card_hidden" } }),
        }),
      );
      expect(tasksSocket.sent.length).toBe(beforeTasks);
      await ctx.hub.fetch(
        new Request("https://workspace-hub/broadcast", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "company_tasks", data: {} }),
        }),
      );
      expect(tasksSocket.sent.length).toBe(beforeTasks + 1);

      const deviceUpgrade = await ctx.hub.fetch(
        new Request(
          "https://workspace-hub/ws?handle=@agent&device_id=dev_123&workspace_id=workspace",
          { headers: { upgrade: "websocket" } },
        ),
      );
      expect(deviceUpgrade.status).toBe(101);
      const deviceSocket = ctx.state.sockets[2] as FakeWebSocket;
      const closed = await ctx.hub.fetch(
        new Request("https://workspace-hub/streams?device_id=dev_123", {
          method: "DELETE",
        }),
      );
      expect(await closed.json()).toEqual({ closed: 1 });
      expect(deviceSocket.closed).toEqual({ code: 4001, reason: "access changed" });
      expect(server.closed).toBeNull();
      expect(tasksSocket.closed).toBeNull();
    } finally {
      restorePair();
    }
  });

  it("authenticates /v1/inbox/ws with a short-lived ticket or CSRF-checked cookie", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const env = {
        ...ctx.env,
        SESSION_SECRET: "test-session-secret-ws-route",
        CORS_ALLOWED_ORIGINS: "https://board.example.com",
      };
      const owner = await seedIdentity(ctx.db, "@owner", "owner");
      const now = new Date().toISOString();
      ctx.db.db
        .prepare(
          `INSERT INTO messages (id, from_handle, to_handle, body, status, created_at, updated_at)
           VALUES ('msg_ws_1', '@owner', '@owner', 'ws-route-replay', 'unread', ?, ?)`,
        )
        .run(now, now);

      const ticketRes = await call(app, env, "/v1/inbox/ws-ticket", {
        method: "POST",
        token: owner.token,
      });
      expect(ticketRes.status).toBe(200);
      const { ticket, expires_in } = (await ticketRes.json()) as { ticket: string; expires_in: number };
      expect(ticket).toBeTruthy();
      expect(expires_in).toBe(30);

      const badTicket = await call(app, env, "/v1/inbox/ws?ticket=bad.ticket&handle=@owner", {
        headers: { upgrade: "websocket" },
      });
      expect(badTicket.status).toBe(401);

      const viaTicket = await call(
        app,
        env,
        `/v1/inbox/ws?ticket=${encodeURIComponent(ticket)}&handle=@owner`,
        { headers: { upgrade: "websocket" } },
      );
      expect(viaTicket.status).toBe(101);
      const ticketSocket = ctx.state.sockets[ctx.state.sockets.length - 1] as FakeWebSocket;
      expect(JSON.stringify(parseFrames(ticketSocket))).toContain("ws-route-replay");

      const replay = await call(
        app,
        env,
        `/v1/inbox/ws?ticket=${encodeURIComponent(ticket)}&handle=@owner`,
        { headers: { upgrade: "websocket" } },
      );
      expect(replay.status).toBe(401);
      expect(((await replay.json()) as { error: { code: string } }).error.code).toBe("ticket_reused");

      const idRow = ctx.db.one<{ id: string }>("SELECT id FROM identities WHERE handle = ?", "@owner")!;
      const cookieValue = await signCookieValue(
        JSON.stringify({ typ: "session", sub: idRow.id, sv: 1, exp: Math.floor(Date.now() / 1000) + 3600 }),
        env.SESSION_SECRET,
        "session",
      );
      const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookieValue)}`;

      const noOrigin = await call(app, env, "/v1/inbox/ws?handle=@owner", {
        headers: { upgrade: "websocket", cookie },
      });
      expect(noOrigin.status).toBe(403);
      expect(((await noOrigin.json()) as { error: { code: string } }).error.code).toBe(
        "csrf_origin_mismatch",
      );

      const withOrigin = await call(app, env, "/v1/inbox/ws?handle=@owner", {
        headers: { upgrade: "websocket", cookie, origin: "https://board.example.com" },
      });
      expect(withOrigin.status).toBe(101);

      const noUpgrade = await call(app, env, "/v1/inbox/ws?handle=@owner", {
        headers: { cookie, origin: "https://board.example.com" },
      });
      expect(noUpgrade.status).toBe(400);
    } finally {
      restorePair();
    }
  });
  it("lets limited-view members mint a WS ticket and receive only company_tasks events", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const env = {
        ...ctx.env,
        SESSION_SECRET: "test-session-secret-ws-limited",
      };
      const member = await seedIdentity(ctx.db, "@member", "builder");
      ctx.db.db.prepare("UPDATE identities SET board_view = 'mine' WHERE handle = '@member'").run();
      const ticketRes = await call(app, env, "/v1/inbox/ws-ticket", {
        method: "POST",
        token: member.token,
      });
      expect(ticketRes.status).toBe(200);
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      const upgrade = await call(
        app,
        env,
        `/v1/inbox/ws?handle=@member&ticket=${encodeURIComponent(ticket)}`,
        { headers: { upgrade: "websocket" } },
      );
      expect(upgrade.status).toBe(101);
      const socket = ctx.state.sockets[ctx.state.sockets.length - 1] as FakeWebSocket;
      expect(socket.attachment).toMatchObject({ tasksOnly: true });
      const framesBefore = parseFrames(socket).length;
      await ctx.hub.fetch(
        new Request("https://workspace-hub/broadcast", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "card", data: { id: "card_limited" } }),
        }),
      );
      expect(parseFrames(socket)).toHaveLength(framesBefore);
      await ctx.hub.fetch(
        new Request("https://workspace-hub/broadcast", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "company_tasks", data: {} }),
        }),
      );
      expect(parseFrames(socket)).toHaveLength(framesBefore + 1);
      expect(parseFrames(socket)[framesBefore]).toMatchObject({ event: "company_tasks" });
    } finally {
      restorePair();
    }
  });

  it("throttles presence storage writes and enforces per-handle/IP WS connection rate limits", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const body = JSON.stringify({
        handle: "@agent",
        machine_id: "machine-1",
        status: "running",
        repo: "repo",
        branch: "main",
        active_card_id: "card_1",
      });
      await ctx.hub.fetch(
        new Request("https://workspace-hub/presence", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      );
      const first = await ctx.hub.fetch(new Request("https://workspace-hub/presence?handle=@agent"));
      const firstUpdated = ((await first.json()) as { presence: Array<{ updated_at: string }> }).presence[0]!
        .updated_at;
      await new Promise((resolve) => setTimeout(resolve, 10));
      await ctx.hub.fetch(
        new Request("https://workspace-hub/presence", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      );
      const second = await ctx.hub.fetch(new Request("https://workspace-hub/presence?handle=@agent"));
      const secondUpdated = ((await second.json()) as { presence: Array<{ updated_at: string }> }).presence[0]!
        .updated_at;
      expect(secondUpdated).toBe(firstUpdated);
      await ctx.hub.fetch(
        new Request("https://workspace-hub/presence", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...JSON.parse(body), status: "waiting_for_you" }),
        }),
      );
      const third = await ctx.hub.fetch(new Request("https://workspace-hub/presence?handle=@agent"));
      const thirdUpdated = ((await third.json()) as { presence: Array<{ updated_at: string }> }).presence[0]!
        .updated_at;
      expect(thirdUpdated).not.toBe(firstUpdated);

      let lastStatus = 0;
      let lastCode = "";
      for (let i = 0; i < 21; i += 1) {
        const res = await ctx.hub.fetch(
          new Request(
            "https://workspace-hub/ws?handle=@agent&workspace_id=workspace&client_ip=203.0.113.5",
            { headers: { upgrade: "websocket" } },
          ),
        );
        lastStatus = res.status;
        if (res.status === 429) {
          lastCode = ((await res.json()) as { error: { code: string } }).error.code;
        }
      }
      expect(lastStatus).toBe(429);
      expect(lastCode).toBe("rate_limited");
    } finally {
      restorePair();
    }
  });


  it("persists single-use WS tickets in Durable Object storage across fresh Hub instances", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const jti = "persisted-jti-0123456789abcdef";
      const exp = Math.floor(Date.now() / 1000) + 30;
      const url = `https://workspace-hub/ws?handle=@agent&workspace_id=workspace&client_ip=203.0.113.8&jti=${jti}&exp=${exp}`;
      const first = await ctx.hub.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
      expect(first.status).toBe(101);
      const freshHub = new WorkspaceHub(
        ctx.state as unknown as ConstructorParameters<typeof WorkspaceHub>[0],
        ctx.env,
      );
      const replay = await freshHub.fetch(new Request(url, { headers: { upgrade: "websocket" } }));
      expect(replay.status).toBe(401);
      expect(((await replay.json()) as { error: { code: string } }).error.code).toBe("ticket_reused");
    } finally {
      restorePair();
    }
  });

  it("does not rewrite identical presence storage across fresh Hub instances", async () => {
    const ctx = createTestContext();
    const body = JSON.stringify({
      handle: "@agent",
      machine_id: "machine-1",
      status: "running",
      repo: "repo",
      branch: "main",
      active_card_id: "card_1",
    });
    await ctx.hub.fetch(
      new Request("https://workspace-hub/presence", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    );
    const first = await ctx.hub.fetch(new Request("https://workspace-hub/presence?handle=@agent"));
    const firstUpdated = ((await first.json()) as { presence: Array<{ updated_at: string }> }).presence[0]!
      .updated_at;
    await new Promise((resolve) => setTimeout(resolve, 15));
    const freshHub = new WorkspaceHub(
      ctx.state as unknown as ConstructorParameters<typeof WorkspaceHub>[0],
      ctx.env,
    );
    await freshHub.fetch(
      new Request("https://workspace-hub/presence", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    );
    const second = await freshHub.fetch(new Request("https://workspace-hub/presence?handle=@agent"));
    const secondUpdated = ((await second.json()) as { presence: Array<{ updated_at: string }> }).presence[0]!
      .updated_at;
    expect(secondUpdated).toBe(firstUpdated);
  });

  it("caps SSE stream lifetime so stale streams release the Durable Object", async () => {
    const ctx = createTestContext();
    ctx.env.SSE_MAX_LIFETIME_MS = "30";
    const owner = await seedIdentity(ctx.db, "@owner", "owner");
    const response = await call(app, ctx.env, "/v1/inbox/stream?handle=@owner", { token: owner.token });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const finished = await new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }, 500);
      void (async () => {
        for (;;) {
          const { done } = await reader.read();
          if (done) {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(true);
            }
            return;
          }
        }
      })();
    });
    expect(finished).toBe(true);
  });

  it("buffers live broadcasts during D1 replay and flushes deduplicated frames after ready", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const now = new Date().toISOString();
      ctx.db.db
        .prepare(
          `INSERT INTO messages (workspace_id, id, from_handle, to_handle, body, status, created_at, updated_at)
           VALUES ('workspace', 'msg_replay_1', '@owner', '@agent', 'replayed-once', 'unread', ?, ?)`,
        )
        .run(now, now);
      const slowDb = new Proxy(ctx.db, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (sql: string) => {
              const stmt = target.prepare(sql);
              if (sql.includes("FROM messages") && sql.includes("SELECT")) {
                return {
                  bind: (...params: unknown[]) => ({
                    all: async () => {
                      await new Promise((resolve) => setTimeout(resolve, 30));
                      return stmt.bind(...params).all();
                    },
                  }),
                };
              }
              return stmt;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const hub = new WorkspaceHub(
        ctx.state as unknown as ConstructorParameters<typeof WorkspaceHub>[0],
        { ...ctx.env, DB: slowDb as unknown as typeof ctx.env.DB },
      );
      const wsPromise = hub.fetch(
        new Request("https://workspace-hub/ws?handle=@agent&workspace_id=workspace", {
          headers: { upgrade: "websocket" },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      const broadcast = (seq: number, body: string) =>
        hub.fetch(
          new Request("https://workspace-hub/broadcast", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              event: "message",
              data: { seq, id: `msg_${seq}`, to_handle: "@agent", body },
            }),
          }),
        );
      const [wsRes] = await Promise.all([
        wsPromise,
        broadcast(1, "duplicate-replay-seq"),
        broadcast(2, "live-after-ready"),
      ]);
      expect(wsRes.status).toBe(101);
      const socket = ctx.state.sockets[0] as FakeWebSocket;
      const frames = parseFrames(socket);
      expect(frames.map((frame) => frame.event)).toEqual(["message", "ready", "message"]);
      expect(frames[0]?.id).toBe(1);
      expect(JSON.stringify(frames[0])).toContain("replayed-once");
      expect(frames[2]?.id).toBe(2);
      expect(JSON.stringify(frames[2])).toContain("live-after-ready");
      expect(JSON.stringify(frames)).not.toContain("duplicate-replay-seq");
    } finally {
      restorePair();
    }
  });

  it("closes the socket and clears replay state when D1 replay fails", async () => {
    const restorePair = installFakeWebSocketPair();
    try {
      const ctx = createTestContext();
      const failingDb = new Proxy(ctx.db, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (sql: string) => {
              if (sql.includes("FROM messages") && sql.includes("SELECT")) {
                return {
                  bind: () => ({
                    all: async () => {
                      throw new Error("D1 replay failed");
                    },
                  }),
                };
              }
              return target.prepare(sql);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const hub = new WorkspaceHub(
        ctx.state as unknown as ConstructorParameters<typeof WorkspaceHub>[0],
        { ...ctx.env, DB: failingDb as unknown as typeof ctx.env.DB },
      );
      const response = await hub.fetch(
        new Request("https://workspace-hub/ws?handle=@agent&workspace_id=workspace", {
          headers: { upgrade: "websocket" },
        }),
      );
      expect(response.status).toBe(500);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("replay_failed");
      const socket = ctx.state.sockets[0] as FakeWebSocket;
      expect(socket.closed).toEqual({ code: 1011, reason: "replay failed" });
      const broadcast = await hub.fetch(
        new Request("https://workspace-hub/broadcast", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: "card", data: { id: "card_after_fail" } }),
        }),
      );
      expect(broadcast.status).toBe(200);
      expect(((await broadcast.json()) as { delivered: number }).delivered).toBe(0);
    } finally {
      restorePair();
    }
  });
});
