import { describe, expect, it } from "vitest";
import { app } from "../src/index";
import { call, createTestContext, seedIdentity } from "./harness";
import type { Env } from "../src/types";

interface RpcEnvelope {
  jsonrpc: string;
  id: unknown;
  result?: { structuredContent?: Record<string, unknown> };
  error?: { code: number; message: string };
}

async function tool(
  env: Env,
  token: string | undefined,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ status: number; body: RpcEnvelope }> {
  const res = await call(app, env, "/mcp", {
    method: "POST",
    token,
    body: { jsonrpc: "2.0", id: `call-${name}`, method: "tools/call", params: { name, arguments: args } },
  });
  return { status: res.status, body: (await res.json()) as RpcEnvelope };
}

describe("unstructured documents layer", () => {
  it("supports REST CRUD, slug upsert, filters and observers", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const observer = await seedIdentity(db, "@viewer", "observer");

    const created = await call(app, env, "/v1/documents", {
      method: "POST",
      token: owner.token,
      body: {
        slug: "research-auth",
        title: "Auth Research",
        body: "# Notes\n\nGoogle OAuth works.",
        tags: ["auth", "research"],
        folder: "Research",
        pinned: true,
        source_agent: "claude",
      },
    });
    expect(created.status).toBe(200);
    const first = ((await created.json()) as { document: { id: string; slug: string; category: string; source_agent: string; pinned: number } }).document;
    expect(first.slug).toBe("research-auth");
    expect(first.category).toBe("Research");
    expect(first.source_agent).toBe("claude");
    expect(first.pinned).toBe(1);

    const upserted = await call(app, env, "/v1/documents", {
      method: "POST",
      token: owner.token,
      body: { slug: "research-auth", title: "Auth Research v2", body: "Updated body", tags: ["auth"] },
    });
    expect(upserted.status).toBe(200);
    const second = ((await upserted.json()) as { document: { id: string; title: string; body: string } }).document;
    expect(second.id).toBe(first.id);
    expect(second.title).toBe("Auth Research v2");
    expect(second.body).toBe("Updated body");
    expect(db.query("SELECT * FROM notes")).toHaveLength(1);

    const bySlug = await call(app, env, "/v1/documents/research-auth", { token: owner.token });
    expect(bySlug.status).toBe(200);
    expect(((await bySlug.json()) as { document: { id: string } }).document.id).toBe(first.id);

    const listed = await call(app, env, "/v1/documents?category=Research", { token: owner.token });
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { documents: unknown[] }).documents).toHaveLength(1);

    const searched = await call(app, env, "/v1/documents/search?q=Updated", { token: owner.token });
    expect(searched.status).toBe(200);
    expect(((await searched.json()) as { documents: unknown[] }).documents).toHaveLength(1);

    const observerWrite = await call(app, env, "/v1/documents", {
      method: "POST",
      token: observer.token,
      body: { title: "Nope", body: "nope" },
    });
    expect(observerWrite.status).toBe(403);
    const observerRead = await call(app, env, "/v1/documents", { token: observer.token });
    expect(observerRead.status).toBe(200);

    const patched = await call(app, env, `/v1/documents/${first.id}`, {
      method: "PATCH",
      token: owner.token,
      body: { pinned: false, folder: "Archive" },
    });
    expect(patched.status).toBe(200);
    expect((await patched.json()) as { document: { pinned: number; category: string } }).toMatchObject({
      document: { pinned: 0, category: "Archive" },
    });

    const deleted = await call(app, env, `/v1/documents/${first.id}`, {
      method: "DELETE",
      token: owner.token,
    });
    expect(deleted.status).toBe(200);
    expect((await call(app, env, "/v1/documents", { token: owner.token }).then((r) => r.json())) as { documents: unknown[] }).toEqual({ documents: [] });
  });

  it("rejects bodies larger than 100 KiB", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const tooBig = "x".repeat(100 * 1024 + 1);
    const res = await call(app, env, "/v1/documents", {
      method: "POST",
      token: owner.token,
      body: { title: "Huge", body: tooBig },
    });
    expect(res.status).toBe(413);
  });

  it("exposes save/read/list/search/delete over MCP for agents", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const observer = await seedIdentity(db, "@viewer", "observer");

    const saved = await tool(env, owner.token, "save_document", {
      slug: "hermes-memory",
      title: "Hermes Memory",
      body: "Agent memory saved without writing a .md file.",
      tags: ["memory", "hermes"],
      category: "Agent Memory",
      source_agent: "codex",
      pinned: true,
    });
    expect(saved.status).toBe(200);
    const savedDoc = saved.body.result?.structuredContent?.document as { id: string; slug: string };
    expect(savedDoc.slug).toBe("hermes-memory");

    const read = await tool(env, owner.token, "read_document", { slug: "hermes-memory" });
    expect(read.status).toBe(200);
    expect((read.body.result?.structuredContent?.document as { body: string }).body).toContain("without writing");

    const missing = await tool(env, owner.token, "read_document", { slug: "missing" });
    expect(missing.status).toBe(404);
    expect(missing.body.error?.code).toBe(-32024);

    const listed = await tool(env, owner.token, "list_documents", { category: "Agent Memory", pinned: true });
    expect((listed.body.result?.structuredContent?.documents as unknown[])).toHaveLength(1);

    const searched = await tool(env, owner.token, "search_documents", { query: "memory" });
    expect((searched.body.result?.structuredContent?.documents as unknown[])).toHaveLength(1);

    const denied = await tool(env, observer.token, "save_document", { title: "Nope" });
    expect(denied.status).toBe(403);

    const removed = await tool(env, owner.token, "delete_document", { slug: "hermes-memory" });
    expect(removed.status).toBe(200);
    expect(((await tool(env, owner.token, "list_documents")).body.result?.structuredContent?.documents as unknown[])).toHaveLength(0);
  });

  it("preserves pre-existing notes with default document columns", async () => {
    const { env, db } = createTestContext();
    const owner = await seedIdentity(db, "@owner", "owner");
    const now = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO notes (id, project_id, card_id, title, body, tags, pinned, created_by, created_at, updated_at)
         VALUES (?, NULL, NULL, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run("note_legacy", "Legacy note", "Old saved note", '["legacy"]', "@owner", now, now);

    const res = await call(app, env, "/v1/documents", { token: owner.token });
    const body = (await res.json()) as { documents: Array<{ id: string; category: string; slug: string | null; tags_list: string[] }> };
    expect(body.documents[0]).toMatchObject({
      id: "note_legacy",
      category: "general",
      slug: null,
      tags_list: ["legacy"],
    });
  });
});
