import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { fetchSafeHtml, isSafePublicHttpsUrl } from "../src/clip";
import { call, closeSse, createTestContext, readSse, seedIdentity } from "./harness";

const PARAGRAPHS = [
  "Our crawler used to write one row at a time, and every write paid for its own round trip to the database. Now it sends five hundred rows in a single request, which cut the median ingest latency from ninety milliseconds to four.",
  "The first version was simple on purpose. Each worker fetched a page, parsed it, and inserted the result before it moved on. That worked well for the first million pages, but the connection pool became the bottleneck long before the processors did.",
  "Batching moved the cost of the network from every row to every flush. A worker now appends its rows to a small buffer in memory, and a background task sends the buffer when it reaches five hundred rows or when fifty milliseconds have passed.",
  "The time limit matters as much as the size limit. Without it, a quiet period would leave rows sitting in memory, and a restart would lose them. With it, the longest delay any reader can notice is shorter than a single animation frame on a slow display.",
  "We also had to decide what happens when one row in a batch is invalid. The database rejects the whole statement, so the worker splits the batch in half and retries each half until the bad row is alone, then records it and carries on.",
];

const ARTICLE_HTML = `<!doctype html><html><head><title>Why we batched our writes</title>
<meta property="article:published_time" content="2026-05-04T10:00:00Z"></head><body>
<nav><a href="/">Home</a> <a href="/docs">Docs</a> <a href="/jobs">Careers</a></nav>
<header><h1>Why we batched our writes</h1><p class="byline">By Tae Kim</p>
<time datetime="2026-05-04">May 4, 2026</time></header>
<article>${PARAGRAPHS.map((text) => `<p>${text}</p>`).join("")}</article>
<footer>Share on LinkedIn</footer></body></html>`;

function html(body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("clip URL safety", () => {
  it.each([
    "http://example.com/a",
    "https://localhost/a",
    "https://app.localhost/a",
    "https://printer.local/a",
    "https://vault.internal/a",
    "https://nas.home.arpa/a",
    "https://vault.internal./a",
    "https://127.0.0.1/a",
    "https://2130706433/a",
    "https://0x7f.1/a",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/a",
    "https://[::1]/a",
    "https://user:pass@example.com/a",
    "https://example.com:8443/a",
    "https://intranet/a",
    "file:///etc/passwd",
    "not a url",
  ])("rejects %s without fetching", async (url) => {
    const fetchImpl = vi.fn();
    expect(isSafePublicHttpsUrl(url)).toBeNull();
    await expect(fetchSafeHtml(url, fetchImpl as unknown as typeof fetch)).rejects.toMatchObject({
      code: "unsafe_url",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("re-validates redirects and follows at most two", async () => {
    const toPrivate = vi.fn(async () => redirect("https://169.254.169.254/"));
    await expect(
      fetchSafeHtml("https://example.com/", toPrivate as unknown as typeof fetch),
    ).rejects.toMatchObject({ code: "unsafe_redirect" });
    expect(toPrivate).toHaveBeenCalledTimes(1);

    const loop = vi.fn(async () => redirect("/again"));
    await expect(
      fetchSafeHtml("https://example.com/", loop as unknown as typeof fetch),
    ).rejects.toMatchObject({ code: "too_many_redirects" });
    expect(loop).toHaveBeenCalledTimes(3);

    const ok = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/final") ? html("<p>hi</p>") : redirect("/final"),
    );
    await expect(
      fetchSafeHtml("https://example.com/", ok as unknown as typeof fetch),
    ).resolves.toMatchObject({ url: "https://example.com/final" });
  });

  it("rejects non-HTML, oversized, failing and unreachable pages", async () => {
    const cases: Array<[() => Promise<Response>, string]> = [
      [async () => new Response("{}", { headers: { "content-type": "application/json" } }), "unsupported_content_type"],
      [async () => html("a".repeat(1024 * 1024 + 1)), "page_too_large"],
      [async () => html("a", { "content-length": "9999999" }), "page_too_large"],
      [async () => new Response("no", { status: 404 }), "fetch_failed"],
      [async () => Promise.reject(new TypeError("network")), "fetch_failed"],
    ];
    for (const [impl, code] of cases) {
      await expect(
        fetchSafeHtml("https://example.com/", impl as unknown as typeof fetch),
      ).rejects.toMatchObject({ code });
    }
  });
});

describe("POST /v1/notes/clip", () => {
  it("extracts an article, stores and audits the note, and broadcasts it", async () => {
    const { env, db } = createTestContext();
    const builder = await seedIdentity(db, "@builder", "builder");
    vi.stubGlobal("fetch", vi.fn(async () => html(ARTICLE_HTML)));

    const stream = await call(app, env, "/v1/inbox/stream?handle=@builder", { token: builder.token });
    const res = await call(app, env, "/v1/notes/clip", {
      method: "POST",
      token: builder.token,
      body: { url: "https://example.com/post#top", tags: ["perf", "web-clip"], pinned: true },
    });
    expect(res.status).toBe(201);
    const payload = (await res.json()) as {
      note: { id: string; title: string; body: string; tags_list: string[]; pinned: number };
      extracted: { url: string; authors: string[]; published_at: string; chars: number };
    };
    expect(payload.note.title).toBe("Why we batched our writes");
    expect(payload.note.body).toContain("Source: https://example.com/post\n");
    expect(payload.note.body).toContain("Our crawler used to write one row at a time");
    expect(payload.note.body).not.toContain("Careers");
    expect(payload.note.tags_list).toEqual(["web-clip", "perf"]);
    expect(payload.note.pinned).toBe(1);
    expect(payload.extracted.authors).toEqual(["Tae Kim"]);
    expect(payload.extracted.published_at).toContain("2026-05-04");
    expect(payload.extracted.chars).toBeGreaterThan(200);

    const row = db.db.prepare("SELECT created_by FROM notes WHERE id = ?").get(payload.note.id);
    expect(row).toMatchObject({ created_by: "@builder" });
    const audit = db.db.prepare("SELECT subject FROM audit_events WHERE action = 'note.clip'").get();
    expect(audit).toMatchObject({ subject: payload.note.id });

    const sse = await readSse(stream, (text) => text.includes("event: note"));
    expect(sse.text).toContain(payload.note.id);
    await closeSse(sse.reader);
  });

  it("denies observers and anonymous callers before fetching, and reports pages without text", async () => {
    const { env, db } = createTestContext();
    const observer = await seedIdentity(db, "@observer", "observer");
    const builder = await seedIdentity(db, "@builder", "builder");
    const fetchMock = vi.fn(async () => html("<html><body></body></html>"));
    vi.stubGlobal("fetch", fetchMock);
    const body = { url: "https://example.com/" };

    const denied = await call(app, env, "/v1/notes/clip", { method: "POST", token: observer.token, body });
    expect(denied.status).toBe(403);
    const anonymous = await call(app, env, "/v1/notes/clip", { method: "POST", body });
    expect(anonymous.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();

    const empty = await call(app, env, "/v1/notes/clip", { method: "POST", token: builder.token, body });
    expect(empty.status).toBe(502);
    expect(await empty.json()).toMatchObject({ error: { code: "extraction_failed" } });
    expect(db.db.prepare("SELECT COUNT(*) AS n FROM notes").get()).toMatchObject({ n: 0 });
  });

  it("serves clip_url over MCP and surfaces unsafe URLs", async () => {
    const { env, db } = createTestContext();
    const builder = await seedIdentity(db, "@builder", "builder");
    vi.stubGlobal("fetch", vi.fn(async () => html(ARTICLE_HTML)));
    const rpc = (url: string) =>
      call(app, env, "/mcp", {
        method: "POST",
        token: builder.token,
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "clip_url", arguments: { url } },
        },
      });

    const ok = (await (await rpc("https://example.com/post")).json()) as {
      result: { structuredContent: { note: { title: string } } };
    };
    expect(ok.result.structuredContent.note.title).toBe("Why we batched our writes");

    const unsafe = await rpc("https://127.0.0.1/");
    expect(unsafe.status).toBe(400);
    expect(await unsafe.json()).toMatchObject({ error: { data: { reason: "unsafe_url" } } });
  });
});
