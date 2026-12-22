import { describe, expect, it, vi } from "vitest";
import {
  MAX_DISK_MB,
  MAX_MEMORY_MIB,
  MAX_VCPU,
  buildRunnerScript,
  clampDurationSec,
  clampInstance,
  executeSandboxRun,
  handleSandboxAlarm,
  postCallback,
  stopSandbox,
  truncateUtf8,
  signSandboxBody,
  verifySandboxSignature,
  type ContainerHandle,
  type RunState,
  type StorageLike,
} from "../src/core";

function createFakeStorage(): StorageLike & { data: Map<string, unknown>; alarmAt: number | null; deletedAlarm: boolean } {
  const data = new Map<string, unknown>();
  return {
    data,
    alarmAt: null,
    deletedAlarm: false,
    async get<T>(key: string) {
      return data.get(key) as T | undefined;
    },
    async put(key: string, value: unknown) {
      data.set(key, value);
    },
    async setAlarm(scheduledTime: number) {
      this.alarmAt = scheduledTime;
    },
    async deleteAlarm() {
      this.deletedAlarm = true;
      this.alarmAt = null;
    },
  };
}

function createFakeContainer(outputText: string, exitCode = 0): ContainerHandle & {
  startedWith: unknown;
  destroyed: boolean;
} {
  return {
    running: false,
    images: { runner: "digest:runner" },
    startedWith: null,
    destroyed: false,
    start(options) {
      this.running = true;
      this.startedWith = options;
    },
    async exec() {
      return {
        async output() {
          return {
            exitCode,
            stdout: new TextEncoder().encode(outputText).buffer as ArrayBuffer,
            stderr: new ArrayBuffer(0),
          };
        },
      };
    },
    async destroy() {
      this.running = false;
      this.destroyed = true;
    },
  };
}

describe("sandbox core", () => {
  it("clamps custom instance limits and durations to Cloudflare Containers defaults", () => {
    expect(clampInstance({ vcpu: 64, memoryMib: 999999, diskMb: 999999 })).toEqual({
      vcpu: MAX_VCPU,
      memoryMib: MAX_MEMORY_MIB,
      diskMb: MAX_DISK_MB,
    });
    expect(clampInstance({ vcpu: 0.001, memoryMib: 10, diskMb: 100 })).toEqual({
      vcpu: 0.0625,
      memoryMib: 256,
      diskMb: 2000,
    });
    expect(clampDurationSec(10)).toBe(60);
    expect(clampDurationSec(9999)).toBe(1800);
  });

  it("verifies HMAC-SHA256 signatures and rejects stale timestamps", async () => {
    const secret = "unit-test-secret-abcdef123456";
    const body = '{"run_id":"run_1"}';
    const now = 1_700_000_000;
    const ts = String(now);
    const sig = await signSandboxBody(secret, ts, body);

    expect(await verifySandboxSignature(secret, ts, `sha256=${sig}`, body, now)).toBe(true);
    expect(await verifySandboxSignature(secret, ts, `sha256=${sig}`, body, now + 301)).toBe(false);
    expect(await verifySandboxSignature(secret, ts, "sha256=" + "0".repeat(64), body, now)).toBe(false);
  });

  it("runs task, posts signed callback, and destroys container in finally", async () => {
    const storage = createFakeStorage();
    const container = createFakeContainer("done build\n---GIT-DIFF---\nfile.ts | 2 +-", 0);
    const callbackCalls: Array<{ url: string; body: string }> = [];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      callbackCalls.push({ url: String(input), body: String(init?.body ?? "") });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const result = await executeSandboxRun(
      container,
      storage,
      "secret-123",
      {
        run_id: "run_1",
        card_id: "card_1",
        title: "Build",
        description: "",
        prompt: "run checks",
        repo: "SnxwFairies-Innovations-Private-Limited/snxwboard",
        branch: "main",
        agent: "opencode",
        tier: "heavy",
        instance: { vcpu: 16, memoryMib: 65536, diskMb: 90000 },
        max_duration_sec: 1200,
        callback_url: "https://api.example.com/v1/sandbox/callback",
      },
      fakeFetch,
    );

    expect(result.status).toBe("completed");
    expect(result.instance).toEqual({ vcpu: 8, memoryMib: 24576, diskMb: 40000 });
    expect(container.destroyed).toBe(true);
    expect(storage.deletedAlarm).toBe(true);
    expect(callbackCalls).toHaveLength(1);
    expect(JSON.parse(callbackCalls[0]!.body).diff_excerpt).toContain("file.ts");
  });

  it("destroys container and marks timed_out on alarm kill-switch", async () => {
    const storage = createFakeStorage();
    const container = createFakeContainer("", 0);
    container.running = true;
    await storage.put("run", {
      run_id: "run_timeout",
      card_id: "card_2",
      status: "running",
      instance: { vcpu: 4, memoryMib: 8192, diskMb: 20000 },
      max_duration_sec: 600,
      callback_url: "https://api.example.com/v1/sandbox/callback",
      started_at: new Date().toISOString(),
    });

    const fakeFetch = vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    await handleSandboxAlarm(container, storage, "secret-123", fakeFetch);

    expect(container.destroyed).toBe(true);
    expect((await storage.get<{ status: string }>("run"))?.status).toBe("timed_out");
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });

  const running: RunState = {
    run_id: "run_x",
    card_id: "card_x",
    status: "running",
    instance: { vcpu: 1, memoryMib: 2048, diskMb: 8000 },
    max_duration_sec: 600,
    callback_url: "https://api.example.com/v1/sandbox/callback",
    started_at: "2026-01-01T00:00:00.000Z",
  };

  it("records stopped and timed_out before the container is destroyed", async () => {
    for (const [expected, act] of [
      ["stopped", stopSandbox],
      ["timed_out", (c: ContainerHandle, s: StorageLike) =>
        handleSandboxAlarm(c, s, "secret-123", (async () => new Response("{}")) as unknown as typeof fetch)],
    ] as const) {
      const storage = createFakeStorage();
      await storage.put("run", running);
      const container = createFakeContainer("", 0);
      let statusAtDestroy = "";
      container.destroy = async () => {
        statusAtDestroy = (storage.data.get("run") as RunState).status;
      };
      await act(container, storage);
      expect(statusAtDestroy).toBe(expected);
    }
  });

  it("retries a callback the edge cannot accept yet and stops once it is accepted", async () => {
    const answers = [404, 503, 200, 200];
    const fakeFetch = vi.fn(async () => new Response("{}", { status: answers.shift() }));
    await postCallback("secret-123", running, fakeFetch as unknown as typeof fetch, [0, 0, 0]);
    expect(fakeFetch).toHaveBeenCalledTimes(3);

    const rejected = vi.fn(async () => new Response("{}", { status: 401 }));
    await postCallback("secret-123", running, rejected as unknown as typeof fetch, [0, 0, 0]);
    expect(rejected).toHaveBeenCalledTimes(1);
  });

  it("cuts text by bytes without splitting a character", () => {
    expect(truncateUtf8("abc", 3)).toBe("abc");
    expect(truncateUtf8("ab\u{1F600}", 5)).toBe("ab");
    expect(new TextEncoder().encode(truncateUtf8("\u6f22".repeat(16_000), 15_000)).byteLength).toBe(15_000);
  });

  it("limits the runner to GitHub over https", () => {
    const script = buildRunnerScript();
    expect(script).toContain("GIT_ALLOW_PROTOCOL=https");
    expect(script).toContain('*://*) echo "invalid repo format" >&2; exit 2 ;;');
    expect(script).not.toContain('REPO_URL="$RUN_REPO"');
  });
});
