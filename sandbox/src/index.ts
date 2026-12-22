import { DurableObject } from "cloudflare:workers";
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import {
  MAX_DISK_MB,
  MAX_MEMORY_MIB,
  MAX_VCPU,
  clampDurationSec,
  clampInstance,
  executeSandboxRun,
  handleSandboxAlarm,
  verifySandboxSignature,
  type ContainerHandle,
  type DispatchPayload,
  type RunState,
  type StorageLike,
} from "./core";

export interface SandboxEnv {
  AGENT_SANDBOX: DurableObjectNamespace;
  SANDBOX_DISPATCH_SECRET?: string;
}

type DurableObjectStateWithContainer = DurableObjectState & {
  container?: ContainerHandle;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export class AgentSandbox extends DurableObject<SandboxEnv> {
  private readonly doState: DurableObjectStateWithContainer;

  constructor(ctx: DurableObjectState, env: SandboxEnv) {
    super(ctx, env);
    this.doState = ctx as DurableObjectStateWithContainer;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const storage = this.doState.storage as unknown as StorageLike;
    const container = this.doState.container;

    if (request.method === "GET" && url.pathname === "/status") {
      const state = await storage.get<RunState>("run");
      if (!state) return jsonResponse({ error: "not_found" }, 404);
      return jsonResponse({ run: state });
    }

    if (request.method === "POST" && url.pathname === "/stop") {
      const current = await storage.get<RunState>("run");
      await storage.deleteAlarm().catch(() => undefined);
      if (container) {
        await container.destroy().catch(() => undefined);
      }
      if (current && current.status === "running") {
        const stopped: RunState = {
          ...current,
          status: "stopped",
          finished_at: new Date().toISOString(),
        };
        await storage.put("run", stopped);
        return jsonResponse({ ok: true, run: stopped });
      }
      return jsonResponse({ ok: true, run: current ?? null });
    }

    if (request.method === "POST" && url.pathname === "/start") {
      if (!container) {
        return jsonResponse({ error: "container_binding_missing" }, 500);
      }
      const dispatch = (await request.json()) as DispatchPayload;
      const secret = this.env.SANDBOX_DISPATCH_SECRET?.trim() ?? "";
      this.doState.waitUntil(executeSandboxRun(container, storage, secret, dispatch));
      return jsonResponse(
        {
          ok: true,
          sandbox_id: dispatch.run_id,
          instance: clampInstance(dispatch.instance),
          max_duration_sec: clampDurationSec(dispatch.max_duration_sec),
        },
        202,
      );
    }

    return jsonResponse({ error: "not_found" }, 404);
  }

  async alarm(): Promise<void> {
    const storage = this.doState.storage as unknown as StorageLike;
    const secret = this.env.SANDBOX_DISPATCH_SECRET?.trim() ?? "";
    await handleSandboxAlarm(this.doState.container, storage, secret);
  }
}

export default {
  async fetch(request: Request, env: SandboxEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse({
        ok: true,
        service: "snxwboard-sandbox",
        limits: {
          max_vcpu: MAX_VCPU,
          max_memory_mib: MAX_MEMORY_MIB,
          max_disk_mb: MAX_DISK_MB,
        },
      });
    }

    const secret = env.SANDBOX_DISPATCH_SECRET?.trim() ?? "";
    if (!secret) {
      return jsonResponse({ error: "sandbox_secret_not_configured" }, 501);
    }

    const rawBody = request.method === "GET" ? "" : await request.text();
    const ok = await verifySandboxSignature(
      secret,
      request.headers.get("x-sandbox-timestamp"),
      request.headers.get("x-sandbox-signature"),
      rawBody,
    );
    if (!ok) {
      return jsonResponse({ error: "invalid_signature" }, 401);
    }

    if (request.method === "POST" && url.pathname === "/dispatch") {
      let payload: DispatchPayload;
      try {
        payload = JSON.parse(rawBody) as DispatchPayload;
      } catch {
        return jsonResponse({ error: "invalid_json" }, 400);
      }
      if (!payload?.run_id || !payload?.card_id) {
        return jsonResponse({ error: "run_id and card_id are required" }, 400);
      }
      const stub = env.AGENT_SANDBOX.get(env.AGENT_SANDBOX.idFromName(payload.run_id));
      return stub.fetch("https://sandbox/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }) as unknown as Promise<Response>;
    }

    const statusMatch = /^\/runs\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && statusMatch) {
      const stub = env.AGENT_SANDBOX.get(
        env.AGENT_SANDBOX.idFromName(decodeURIComponent(statusMatch[1])),
      );
      return stub.fetch("https://sandbox/status") as unknown as Promise<Response>;
    }

    const stopMatch = /^\/runs\/([^/]+)\/stop$/.exec(url.pathname);
    if (request.method === "POST" && stopMatch) {
      const stub = env.AGENT_SANDBOX.get(
        env.AGENT_SANDBOX.idFromName(decodeURIComponent(stopMatch[1])),
      );
      return stub.fetch("https://sandbox/stop", { method: "POST" }) as unknown as Promise<Response>;
    }

    return jsonResponse({ error: "not_found" }, 404);
  },
};
