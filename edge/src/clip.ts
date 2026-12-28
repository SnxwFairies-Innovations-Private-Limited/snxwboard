import type { Context } from "hono";
import type { AppEnv, Env, Identity, NoteRow } from "./types";
import { auditStmt, broadcast } from "./core";
import {
  PayloadTooLargeError,
  jsonError,
  newId,
  normalizeTags,
  nowIso,
  optionalString,
  readJsonObject,
  readStreamCapped,
} from "./http";

const MAX_HTML_BYTES = 1024 * 1024;
const MAX_TEXT_BYTES = 32 * 1024;
const MAX_REDIRECTS = 2;
const FETCH_TIMEOUT_MS = 8000;
const MAX_URL_LENGTH = 2048;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BLOCKED_SUFFIXES = ["localhost", "local", "internal", "arpa", "test", "invalid"];

export class ClipError extends Error {
  constructor(
    readonly status: 400 | 403 | 413 | 415 | 502,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ClipError";
  }
}

export interface ClippedArticle {
  title: string;
  authors: string[];
  published_at: string | null;
  text: string;
}

export interface ClipInput {
  url?: unknown;
  project_id?: unknown;
  card_id?: unknown;
  tags?: unknown;
  pinned?: unknown;
}

export interface ClipResult {
  note: NoteRow & { tags_list: string[] };
  extracted: {
    url: string;
    title: string;
    authors: string[];
    published_at: string | null;
    chars: number;
  };
}

export function isSafePublicHttpsUrl(raw: string): URL | null {
  if (raw.length > MAX_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.port) return null;
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host.includes(".") || host.startsWith("[") || host.includes(":")) return null;
  if (/^\d+(\.\d+)*$/.test(host)) return null;
  if (BLOCKED_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) return null;
  url.hash = "";
  return url;
}

export function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

export async function fetchSafeHtml(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ html: string; url: string }> {
  let current = isSafePublicHttpsUrl(rawUrl);
  if (!current) {
    throw new ClipError(400, "unsafe_url", "url must be a public https:// address");
  }
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response: Response = await fetchImpl(current.toString(), {
        redirect: "manual",
        signal,
        headers: { accept: "text/html,application/xhtml+xml", "user-agent": "snxwboard-clip/0.1" },
      });
      if (REDIRECT_STATUSES.has(response.status)) {
        const location: string | null = response.headers.get("location");
        await response.body?.cancel();
        let target: URL | null = null;
        try {
          target = location ? isSafePublicHttpsUrl(new URL(location, current).toString()) : null;
        } catch {
          target = null;
        }
        if (!target) {
          throw new ClipError(400, "unsafe_redirect", "The page redirected to an address that is not allowed");
        }
        current = target;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new ClipError(502, "fetch_failed", `The page returned HTTP ${response.status}`);
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!/^\s*(text\/html|application\/xhtml\+xml)\s*(;|$)/i.test(contentType)) {
        await response.body?.cancel();
        throw new ClipError(415, "unsupported_content_type", "The page is not HTML");
      }
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (declared > MAX_HTML_BYTES) {
        await response.body?.cancel();
        throw new PayloadTooLargeError();
      }
      const bytes = response.body
        ? await readStreamCapped(response.body as ReadableStream<Uint8Array>, MAX_HTML_BYTES)
        : new Uint8Array();
      const charset = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1] ?? "utf-8";
      let html: string;
      try {
        html = new TextDecoder(charset).decode(bytes);
      } catch {
        html = new TextDecoder().decode(bytes);
      }
      return { html, url: current.toString() };
    }
  } catch (err) {
    if (err instanceof ClipError) throw err;
    if (err instanceof PayloadTooLargeError) {
      throw new ClipError(413, "page_too_large", "The page is larger than 1 MiB");
    }
    throw new ClipError(502, "fetch_failed", "Could not fetch the page");
  }
  throw new ClipError(400, "too_many_redirects", "The page redirected too many times");
}

export async function extractClippedArticle(html: string, url: string): Promise<ClippedArticle> {
  let result: Awaited<ReturnType<typeof import("webxtract").extract>>;
  try {
    const { extract } = await import("webxtract");
    result = await extract(html, { url });
  } catch (err) {
    console.error("clip extraction failed", err instanceof Error ? err.message : "unknown error");
    throw new ClipError(502, "extraction_failed", "Could not extract readable text from the page");
  }
  const text = truncateUtf8((result.bodyText ?? "").trim(), MAX_TEXT_BYTES);
  if (!text) {
    throw new ClipError(502, "extraction_failed", "No readable article text was found on the page");
  }
  return {
    title: optionalString(result.title, 300) ?? new URL(url).hostname,
    authors: result.authors
      .map((author) => author.trim().slice(0, 200))
      .filter(Boolean)
      .slice(0, 10),
    published_at: optionalString(result.publishedAt, 64),
    text,
  };
}

export async function clipUrlToNote(
  env: Env,
  identity: Identity,
  input: ClipInput,
  fetchImpl: typeof fetch = fetch,
): Promise<ClipResult> {
  if (identity.role === "observer") {
    throw new ClipError(403, "forbidden", "Observer identities are read-only");
  }
  if (typeof input.url !== "string" || !input.url.trim()) {
    throw new ClipError(400, "invalid_url", "url is required");
  }
  const page = await fetchSafeHtml(input.url.trim(), fetchImpl);
  const article = await extractClippedArticle(page.html, page.url);

  const header = [`Source: ${page.url}`];
  if (article.authors.length > 0) header.push(`Authors: ${article.authors.join(", ")}`);
  if (article.published_at) header.push(`Published: ${article.published_at}`);
  const body = `${header.join("\n")}\n\n${article.text}`;
  const tags = [...new Set(["web-clip", ...normalizeTags(input.tags)])];
  const now = nowIso();
  const id = newId("note");

  const workspaceId = identity.workspace_id || "workspace";
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO notes (id, workspace_id, project_id, card_id, title, body, tags, pinned, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    ).bind(
      id,
      workspaceId,
      optionalString(input.project_id, 200),
      optionalString(input.card_id, 200),
      article.title,
      body,
      JSON.stringify(tags),
      input.pinned === true ? 1 : 0,
      identity.handle,
      now,
      now,
    ),
    auditStmt(env.DB, {
      actor: identity.handle,
      action: "note.clip",
      subject: id,
      detail: { url: page.url, chars: article.text.length },
      workspace_id: workspaceId,
    }),
  ]);

  const note = { ...(results[0]!.results[0] as NoteRow), tags_list: tags };
  await broadcast(env, "note", note, workspaceId);
  return {
    note,
    extracted: {
      url: page.url,
      title: article.title,
      authors: article.authors,
      published_at: article.published_at,
      chars: article.text.length,
    },
  };
}

export async function handleClipNote(c: Context<AppEnv>): Promise<Response> {
  const parsed = await readJsonObject(c);
  if (!parsed.ok) return parsed.response;
  try {
    return c.json(await clipUrlToNote(c.env, c.get("identity"), parsed.value), 201);
  } catch (err) {
    if (err instanceof ClipError) return jsonError(c, err.status, err.code, err.message);
    throw err;
  }
}
