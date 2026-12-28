import { afterEach, describe, expect, it } from "vitest";
import { app } from "../src/index";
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
        new Request("https://workspace-hub/streams?device_id=dev_123&handle=@agent", {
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

      const idRow = ctx.db.one<{ id: string }>("SELECT id FROM identities WHERE handle = ?", "@owner")!;
      const cookieValue = await signCookieValue(
        JSON.stringify({ sub: idRow.id, exp: Math.floor(Date.now() / 1000) + 3600 }),
        env.SESSION_SECRET,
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
});
