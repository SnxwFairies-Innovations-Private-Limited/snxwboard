import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { call, closeSse, createTestContext, readSse, seedIdentity } from "./harness";

async function send(
  env: Parameters<typeof call>[1],
  token: string,
  body: Record<string, unknown>,
): Promise<{ seq: number; id: string; status: string }> {
  const response = await call(app, env, "/v1/messages", { method: "POST", token, body });
  expect(response.status).toBe(200);
  return (await response.json()) as { seq: number; id: string; status: string };
}

describe("inbox stream", () => {
  it("replays unread messages on connect, then only newer messages on reconnect", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const agent = await seedIdentity(db, "@agent", "builder");

    const first = await send(env, owner.token, {
      from_handle: "@owner",
      to_handle: "@agent",
      body: "first-unique-body",
    });
    const second = await send(env, owner.token, {
      from_handle: "@owner",
      to_handle: "@agent",
      body: "second-unique-body",
    });

    const response = await call(app, env, "/v1/inbox/stream?handle=@agent", { token: agent.token });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("cache-control")).toContain("no-cache");

    const firstRead = await readSse(response, (text) => text.includes(":ok\n\n"));
    expect(firstRead.text).toContain("event: message");
    expect(firstRead.text).toContain(`id: ${first.seq}`);
    expect(firstRead.text).toContain(`id: ${second.seq}`);
    expect(firstRead.text).toContain("first-unique-body");
    expect(firstRead.text).toContain("second-unique-body");
    await closeSse(firstRead.reader);

    for (const message of [first, second]) {
      const ack = await call(app, env, `/v1/messages/${message.id}/ack`, {
        method: "POST",
        token: agent.token,
        body: { status: "done" },
      });
      expect(ack.status).toBe(200);
    }

    const third = await send(env, owner.token, {
      from_handle: "@owner",
      to_handle: "@agent",
      body: "third-unique-body",
    });

    const reconnect = await call(app, env, "/v1/inbox/stream?handle=@agent", {
      token: agent.token,
      headers: { "last-event-id": String(second.seq) },
    });
    expect(reconnect.status).toBe(200);
    const secondRead = await readSse(reconnect, (text) => text.includes(":ok\n\n"));
    expect(secondRead.text).toContain("third-unique-body");
    expect(secondRead.text).toContain(`id: ${third.seq}`);
    expect(secondRead.text).not.toContain("first-unique-body");
    expect(secondRead.text).not.toContain("second-unique-body");
    await closeSse(secondRead.reader);
  });

  it("pages through a backlog larger than one replay page", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const agent = await seedIdentity(db, "@agent", "builder");

    const now = new Date().toISOString();
    const insert = db.db.prepare(
      `INSERT INTO messages (id, from_handle, to_handle, body, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'unread', ?, ?)`,
    );
    for (let i = 1; i <= 501; i += 1) {
      insert.run(`msg_${i}`, owner.handle, agent.handle, `body-${i}`, now, now);
    }

    const response = await call(app, env, "/v1/inbox/stream?handle=@agent", { token: agent.token });
    expect(response.status).toBe(200);
    const read = await readSse(response, (text) => text.includes(":ok\n\n"), 5000);
    expect(read.text.match(/event: message/g)).toHaveLength(501);
    expect(read.text).toContain("body-501");
    await closeSse(read.reader);
  });

  it("emits a heartbeat comment while the connection is open", async () => {
    const { env, db } = createTestContext();
    const agent = await seedIdentity(db, "@agent", "builder");

    const response = await call(app, env, "/v1/inbox/stream?handle=@agent", { token: agent.token });
    expect(response.status).toBe(200);

    const read = await readSse(response, (text) => text.includes(":\n\n"), 3000);
    expect(read.text).toContain(":ok\n\n");
    expect(read.text).toContain(":\n\n");
    await closeSse(read.reader);
  });

  it("does not block a write on a stream that is not being read", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const agent = await seedIdentity(db, "@agent", "builder");

    const stream = await call(app, env, "/v1/inbox/stream?handle=@agent", { token: agent.token });
    expect(stream.status).toBe(200);
    const stalled = stream.body!.getReader(); // Deliberately never read.

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("POST blocked behind a stalled SSE reader")), 2000);
    });

    try {
      const response = await Promise.race([
        call(app, env, "/v1/messages", {
          method: "POST",
          token: owner.token,
          body: { from_handle: "@owner", to_handle: "@agent", body: "must not block" },
        }),
        timeout,
      ]);
      expect(response.status).toBe(200);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      await closeSse(stalled);
    }
  });

  it("refuses to read another handle's inbox", async () => {
    const { env, db } = createTestContext();
    const spy = await seedIdentity(db, "@spy", "builder");
    const response = await call(app, env, "/v1/inbox/stream?handle=@agent", { token: spy.token });
    expect(response.status).toBe(403);
  });

  it("tracks presence through the hub", async () => {
    const { env, db } = createTestContext();
    const agent = await seedIdentity(db, "@agent", "builder");

    const published = await call(app, env, "/v1/presence", {
      method: "POST",
      token: agent.token,
      body: {
        handle: "@agent",
        machine_id: "machine-1",
        status: "running",
        repo: "snxwboard",
        branch: "main",
        active_card_id: "card_1",
      },
    });
    expect(published.status).toBe(200);
    const publishedBody = (await published.json()) as { presence: { status: string; updated_at: string } };
    expect(publishedBody.presence.status).toBe("running");
    expect(typeof publishedBody.presence.updated_at).toBe("string");

    const listed = await call(app, env, "/v1/presence", { token: agent.token });
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as { presence: Array<{ handle: string; repo: string }> };
    expect(listedBody.presence).toHaveLength(1);
    expect(listedBody.presence[0]).toMatchObject({ handle: "@agent", repo: "snxwboard" });
  });

  it("marks presence older than the staleness window as offline", async () => {
    const { env, db, state } = createTestContext();
    const agent = await seedIdentity(db, "@agent", "builder");

    await state.storage.put("presence:@agent", {
      handle: "@agent",
      machine_id: "machine-1",
      status: "running",
      repo: "snxwboard",
      branch: "main",
      active_card_id: null,
      updated_at: "2000-01-01T00:00:00.000Z",
    });

    const listed = await call(app, env, "/v1/presence", { token: agent.token });
    const body = (await listed.json()) as {
      presence: Array<{ status: string; stale?: boolean }>;
    };
    expect(body.presence[0].status).toBe("offline");
    expect(body.presence[0].stale).toBe(true);
  });

  it("rejects presence published for another handle", async () => {
    const { env, db } = createTestContext();
    const agent = await seedIdentity(db, "@agent", "builder");
    const response = await call(app, env, "/v1/presence", {
      method: "POST",
      token: agent.token,
      body: { handle: "@someone-else", machine_id: "m", status: "online" },
    });
    expect(response.status).toBe(403);
  });

  it("isolates live broadcasts and replay per handle so one stream never sees another handle's messages", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const alice = await seedIdentity(db, "@alice", "builder");
    const bob = await seedIdentity(db, "@bob", "builder");
    const observer = await seedIdentity(db, "@observer", "observer");

    // Observer cannot open another handle's stream.
    const spyStream = await call(app, env, "/v1/inbox/stream?handle=@bob", { token: observer.token });
    expect(spyStream.status).toBe(403);

    // Seed pre-existing messages for both handles before connecting.
    await send(env, owner.token, { from_handle: "@owner", to_handle: "@bob", body: "bob-secret-pre" });
    await send(env, owner.token, { from_handle: "@owner", to_handle: "@alice", body: "alice-pre" });

    // Open concurrent streams for @alice and @bob.
    const aliceRes = await call(app, env, "/v1/inbox/stream?handle=@alice", { token: alice.token });
    const bobRes = await call(app, env, "/v1/inbox/stream?handle=@bob", { token: bob.token });
    expect(aliceRes.status).toBe(200);
    expect(bobRes.status).toBe(200);

    const aliceInit = await readSse(aliceRes, (t) => t.includes(":ok\n\n"));
    const bobInit = await readSse(bobRes, (t) => t.includes(":ok\n\n"));
    expect(aliceInit.text).toContain("alice-pre");
    expect(aliceInit.text).not.toContain("bob-secret-pre");
    expect(bobInit.text).toContain("bob-secret-pre");
    expect(bobInit.text).not.toContain("alice-pre");

    // Send a live message to @bob, then a live sentinel message to @alice.
    // Once @alice receives its sentinel, @bob's earlier live message must NOT have appeared on @alice's stream.
    await send(env, owner.token, { from_handle: "@owner", to_handle: "@bob", body: "bob-secret-live" });
    await send(env, owner.token, {
      from_handle: "@owner",
      to_handle: "@alice",
      body: "alice-live\n\nevent: fake\ndata: injected",
    });

    const decoder = new TextDecoder();
    const readUntil = async (reader: ReadableStreamDefaultReader<Uint8Array>, needle: string) => {
      let buf = "";
      const deadline = Date.now() + 3000;
      while (!buf.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${needle}; got: ${buf}`);
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      return buf;
    };

    const bobLive = await readUntil(bobInit.reader, "bob-secret-live");
    const aliceLive = await readUntil(aliceInit.reader, "alice-live");
    expect(bobLive).toContain("bob-secret-live");
    expect(bobLive).not.toContain("alice-live");
    expect(aliceLive).toContain("alice-live");
    expect(aliceLive).not.toContain("bob-secret-live");
    // Newlines in body must stay JSON-escaped, not inject a raw SSE event line.
    expect(aliceLive).not.toContain("\nevent: fake\n");

    await closeSse(aliceInit.reader);
    await closeSse(bobInit.reader);

    // Reconnect with Last-Event-ID: 0 must also never include @bob's messages.
    const reconnect = await call(app, env, "/v1/inbox/stream?handle=@alice", {
      token: alice.token,
      headers: { "last-event-id": "0" },
    });
    const replay = await readSse(reconnect, (t) => t.includes(":ok\n\n"));
    expect(replay.text).toContain("alice-pre");
    expect(replay.text).toContain("alice-live");
    expect(replay.text).not.toContain("bob-secret-pre");
    expect(replay.text).not.toContain("bob-secret-live");
    await closeSse(replay.reader);
  });
});
