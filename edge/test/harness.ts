import type {
  D1Database,
  DurableObjectNamespace,
  DurableObjectState,
} from "@cloudflare/workers-types";
import type { Env, Role } from "../src/types";
import { WorkspaceHub } from "../src/hub";
import { sha256Hex } from "../src/auth";
import { TestD1 } from "./d1";

export const TEST_OPS_SECRET = "test-ops-secret-not-a-real-secret";

class FakeStorage {
  private readonly data = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }

  async list<T>(options?: { prefix?: string }): Promise<Map<string, T>> {
    const prefix = options?.prefix ?? "";
    const out = new Map<string, T>();
    for (const [key, value] of this.data) {
      if (key.startsWith(prefix)) out.set(key, value as T);
    }
    return out;
  }
}

export interface FakeSocket {
  sent: (string | ArrayBuffer)[];
  closed: { code?: number; reason?: string } | null;
  attachment: unknown;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  accept(): void;
}

export class FakeWebSocket implements FakeSocket {
  sent: (string | ArrayBuffer)[] = [];
  closed: { code?: number; reason?: string } | null = null;
  attachment: unknown = undefined;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  readyState = 0;

  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }

  deserializeAttachment(): unknown {
    return this.attachment;
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
    this.readyState = 3;
  }

  accept(): void {
    this.readyState = 1;
  }
}

class FakeState {
  readonly storage = new FakeStorage();
  readonly sockets: FakeSocket[] = [];
  webSocketAutoResponse: unknown = null;
  waitUntil(promise: Promise<unknown>): void {
    void promise.catch(() => undefined);
  }
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
  setWebSocketAutoResponse(pair: unknown): void {
    this.webSocketAutoResponse = pair;
  }
  acceptWebSocket(ws: FakeSocket, _tags?: string[]): void {
    ws.accept();
    this.sockets.push(ws);
  }
  getWebSockets(): FakeSocket[] {
    return this.sockets.filter((socket) => !socket.closed);
  }
}

export interface TestContext {
  db: TestD1;
  env: Env;
  hub: WorkspaceHub;
  state: FakeState;
  hubs: Map<string, { hub: WorkspaceHub; state: FakeState }>;
}

export function createTestContext(): TestContext {
  const db = new TestD1();
  const state = new FakeState();

  const env = {
    DB: db as unknown as D1Database,
    WORKSPACE_HUB: undefined as unknown as DurableObjectNamespace,
    OPS_INGEST_SECRET: TEST_OPS_SECRET,
    HEARTBEAT_MS: "40",
    WORKSPACE_ID: "test",
    RATE_LIMIT_PER_MIN: "0",
  } as Env;

  const hub = new WorkspaceHub(state as unknown as DurableObjectState, env);
  const hubs = new Map<string, { hub: WorkspaceHub; state: FakeState }>();
  hubs.set("workspace", { hub, state });
  hubs.set("test", { hub, state });

  const hubFor = (name: string) => {
    const key = name || "workspace";
    let entry = hubs.get(key);
    if (!entry) {
      const instanceState = new FakeState();
      entry = { hub: new WorkspaceHub(instanceState as unknown as DurableObjectState, env), state: instanceState };
      hubs.set(key, entry);
    }
    return entry;
  };

  const namespace = {
    idFromName: (name: string) => name,
    idFromString: (id: string) => id,
    newUniqueId: () => crypto.randomUUID(),
    get: (id: unknown) => {
      const name = String(id);
      return {
        id,
        name,
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          hubFor(name).hub.fetch(new Request(input as RequestInfo, init)),
      };
    },
    jurisdiction: () => namespace,
  };

  env.WORKSPACE_HUB = namespace as unknown as DurableObjectNamespace;
  return { db, env, hub, state, hubs };
}

export function installFakeWebSocketPair(): () => void {
  const previous = (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;
  class Pair {
    0: FakeWebSocket;
    1: FakeWebSocket;
    constructor() {
      this[0] = new FakeWebSocket();
      this[1] = new FakeWebSocket();
    }
  }
  (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair = Pair;
  return () => {
    (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair = previous;
  };
}

export interface SeededIdentity {
  handle: string;
  token: string;
  headers: Record<string, string>;
}

export async function seedIdentity(
  db: TestD1,
  handle: string,
  role: Role,
  token?: string,
  email?: string,
): Promise<SeededIdentity> {
  const rawToken = token ?? `tok_${handle.replace(/^@/, "")}_${crypto.randomUUID().replace(/-/g, "")}`;
  const hash = await sha256Hex(rawToken);
  const now = new Date().toISOString();
  db.db
    .prepare(
      `INSERT INTO identities
         (id, handle, email, display_name, role, token_hash, machine_id, email_verified_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `idn_${crypto.randomUUID().replace(/-/g, "")}`,
      handle,
      email ? email.toLowerCase() : null,
      null,
      role,
      hash,
      null,
      email ? now : null,
      now,
      now,
    );
  return { handle, token: rawToken, headers: { authorization: `Bearer ${rawToken}` } };
}

export interface CallOptions {
  method?: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export async function call(
  app: { request: (...args: never[]) => Response | Promise<Response> },
  env: Env,
  path: string,
  options: CallOptions = {},
): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let body: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.body);
  }
  return (app.request as unknown as (
    input: string,
    init: RequestInit,
    env: Env,
  ) => Promise<Response>)(path, { method: options.method ?? "GET", headers, body }, env);
}

export interface SseRead {
  text: string;
  reader: ReadableStreamDefaultReader<Uint8Array>;
}

export async function readSse(
  response: Response,
  until: (text: string) => boolean,
  timeoutMs = 3000,
): Promise<SseRead> {
  if (!response.body) throw new Error("SSE response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`SSE timeout after ${timeoutMs}ms; received: ${text.slice(0, 600)}`));
    }, timeoutMs);
  });
  try {
    while (!until(text)) {
      const result = await Promise.race([reader.read(), timeout]);
      if (result.done) break;
      text += decoder.decode(result.value, { stream: true });
    }
    return { text, reader };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function closeSse(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
  }
}

const originalFetch = globalThis.fetch;

export function stubFetch(implementation: unknown): void {
  globalThis.fetch = implementation as typeof fetch;
}

export function restoreFetch(): void {
  globalThis.fetch = originalFetch;
}
