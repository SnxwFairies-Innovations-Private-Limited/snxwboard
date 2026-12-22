export const MAX_VCPU = 8;
export const MIN_VCPU = 0.0625;
export const MAX_MEMORY_MIB = 24576;
export const MIN_MEMORY_MIB = 256;
export const MAX_DISK_MB = 40000;
export const MIN_DISK_MB = 2000;
export const MIN_DURATION_SEC = 60;
export const MAX_DURATION_SEC = 1800;
export const MAX_DIFF_BYTES = 32 * 1024;
export const MAX_SKEW_SECONDS = 300;
const MAX_PROMPT_BYTES = 15_000;
const CALLBACK_RETRY_DELAYS_MS = [1_000, 4_000, 10_000];

const encoder = new TextEncoder();

export function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = encoder.encode(value);
  if (bytes.byteLength <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

export interface InstanceSpec {
  vcpu: number;
  memoryMib: number;
  diskMb: number;
}

export interface DispatchPayload {
  run_id: string;
  card_id: string;
  title: string;
  description: string;
  prompt: string;
  repo: string | null;
  branch: string | null;
  agent: string;
  tier: string;
  instance: InstanceSpec;
  max_duration_sec: number;
  callback_url: string;
}

export interface RunState {
  run_id: string;
  card_id: string;
  status: "running" | "completed" | "failed" | "stopped" | "timed_out";
  instance: InstanceSpec;
  max_duration_sec: number;
  callback_url: string;
  summary?: string;
  diff_excerpt?: string;
  exit_code?: number;
  error?: string;
  started_at: string;
  finished_at?: string;
}

export interface ContainerExecResult {
  exitCode: number;
  stdout: ArrayBuffer;
  stderr: ArrayBuffer;
}

export interface ContainerHandle {
  running: boolean;
  images: Record<string, string>;
  start(options: {
    image: string;
    enableInternet: boolean;
    entrypoint: string[];
    instance: InstanceSpec;
  }): void;
  exec(
    cmd: string[],
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      stderr?: "pipe" | "ignore" | "combined";
    },
  ): Promise<{ output(): Promise<ContainerExecResult> }>;
  destroy(): Promise<void>;
}

export interface StorageLike {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export function clampInstance(raw?: Partial<InstanceSpec>): InstanceSpec {
  const vcpuRaw = typeof raw?.vcpu === "number" && Number.isFinite(raw.vcpu) ? raw.vcpu : 4;
  const memRaw =
    typeof raw?.memoryMib === "number" && Number.isFinite(raw.memoryMib) ? raw.memoryMib : 8192;
  const diskRaw =
    typeof raw?.diskMb === "number" && Number.isFinite(raw.diskMb) ? raw.diskMb : 20000;
  return {
    vcpu: Math.max(MIN_VCPU, Math.min(MAX_VCPU, vcpuRaw)),
    memoryMib: Math.round(Math.max(MIN_MEMORY_MIB, Math.min(MAX_MEMORY_MIB, memRaw))),
    diskMb: Math.round(Math.max(MIN_DISK_MB, Math.min(MAX_DISK_MB, diskRaw))),
  };
}

export function clampDurationSec(raw: unknown): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : 900;
  return Math.max(MIN_DURATION_SEC, Math.min(MAX_DURATION_SEC, n));
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  const out = new Uint8Array(new ArrayBuffer(32));
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function signSandboxBody(
  secret: string,
  timestamp: string,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifySandboxSignature(
  secret: string,
  timestamp: string | null | undefined,
  signatureHeader: string | null | undefined,
  rawBody: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!secret || !timestamp || !signatureHeader) return false;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > MAX_SKEW_SECONDS) return false;
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(signatureHeader.trim());
  if (!match) return false;
  const provided = hexToBytes(match[1]);
  if (!provided) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, provided, encoder.encode(`${timestamp}.${rawBody}`));
}

export function buildRunnerScript(): string {
  return [
    "set -euo pipefail",
    "export GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https",
    "echo \"snxwboard-sandbox start agent=${RUN_AGENT} tier=${RUN_TIER}\"",
    "if [ -n \"${RUN_REPO:-}\" ]; then",
    "  case \"$RUN_REPO\" in",
    "    *://*) echo \"invalid repo format\" >&2; exit 2 ;;",
    "    */*) REPO_URL=\"https://github.com/${RUN_REPO}.git\" ;;",
    "    *) echo \"invalid repo format\" >&2; exit 2 ;;",
    "  esac",
    "  if [ -n \"${RUN_BRANCH:-}\" ]; then",
    "    git clone --depth=1 --branch=\"$RUN_BRANCH\" -- \"$REPO_URL\" repo",
    "  else",
    "    git clone --depth=1 -- \"$REPO_URL\" repo",
    "  fi",
    "  cd repo",
    "  git status --short",
    "fi",
    "echo \"checkout only: no agent was started\"",
    "printf 'task=%s\\n' \"${RUN_TITLE:-}\"",
    "printf 'prompt_len=%s\\n' \"${#RUN_PROMPT}\"",
    "if [ -d .git ]; then",
    "  echo \"---GIT-DIFF---\"",
    "  git diff --stat || true",
    "fi",
  ].join("\n");
}

export async function postCallback(
  secret: string,
  state: RunState,
  fetchImpl: typeof fetch = fetch,
  retryDelaysMs: readonly number[] = CALLBACK_RETRY_DELAYS_MS,
): Promise<void> {
  if (!secret || !state.callback_url) return;
  const payload = JSON.stringify({
    run_id: state.run_id,
    status: state.status,
    summary: state.summary,
    diff_excerpt: state.diff_excerpt,
    exit_code: state.exit_code,
    error: state.error,
  });
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt - 1]));
    }
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signSandboxBody(secret, ts, payload);
    const response = await fetchImpl(state.callback_url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-sandbox-timestamp": ts,
        "x-sandbox-signature": `sha256=${sig}`,
      },
      body: payload,
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    await response?.body?.cancel().catch(() => undefined);
    if (response && response.status !== 404 && response.status !== 429 && response.status < 500) return;
  }
}

export async function executeSandboxRun(
  container: ContainerHandle,
  storage: StorageLike,
  secret: string,
  dispatch: DispatchPayload,
  fetchImpl: typeof fetch = fetch,
): Promise<RunState> {
  const instance = clampInstance(dispatch.instance);
  const maxDurationSec = clampDurationSec(dispatch.max_duration_sec);
  const state: RunState = {
    run_id: dispatch.run_id,
    card_id: dispatch.card_id,
    status: "running",
    instance,
    max_duration_sec: maxDurationSec,
    callback_url: dispatch.callback_url,
    started_at: new Date().toISOString(),
  };

  await storage.put("run", state);
  await storage.setAlarm(Date.now() + maxDurationSec * 1000);

  const decoder = new TextDecoder();
  try {
    if (!container.running) {
      container.start({
        image: container.images.runner ?? "runner",
        enableInternet: true,
        entrypoint: ["sleep", "infinity"],
        instance,
      });
    }
    const proc = await container.exec(["bash", "-lc", buildRunnerScript()], {
      cwd: "/workspace",
      stderr: "combined",
      env: {
        RUN_AGENT: dispatch.agent,
        RUN_TIER: dispatch.tier,
        RUN_REPO: dispatch.repo ?? "",
        RUN_BRANCH: dispatch.branch ?? "",
        RUN_TITLE: truncateUtf8(dispatch.title, 1_000),
        RUN_PROMPT: truncateUtf8(dispatch.prompt, MAX_PROMPT_BYTES),
      },
    });
    const out = await proc.output();
    const combined = decoder.decode(out.stdout);
    const current = await storage.get<RunState>("run");
    if (current && (current.status === "stopped" || current.status === "timed_out")) {
      return current;
    }
    const markerIdx = combined.indexOf("---GIT-DIFF---");
    const summaryRaw = markerIdx >= 0 ? combined.slice(0, markerIdx) : combined;
    const diffRaw = markerIdx >= 0 ? combined.slice(markerIdx + "---GIT-DIFF---".length) : "";
    const finalState: RunState = {
      ...state,
      status: out.exitCode === 0 ? "completed" : "failed",
      summary: truncateUtf8(summaryRaw.trim(), 4000) || `Exited with code ${out.exitCode}`,
      diff_excerpt: truncateUtf8(diffRaw.trim(), MAX_DIFF_BYTES) || undefined,
      exit_code: out.exitCode,
      finished_at: new Date().toISOString(),
    };
    await storage.put("run", finalState);
    await container.destroy().catch(() => undefined);
    await postCallback(secret, finalState, fetchImpl).catch(() => undefined);
    return finalState;
  } catch (err) {
    const current = await storage.get<RunState>("run");
    if (current && (current.status === "stopped" || current.status === "timed_out")) {
      return current;
    }
    const failedState: RunState = {
      ...state,
      status: "failed",
      error: err instanceof Error ? err.message.slice(0, 2000) : "sandbox execution failed",
      finished_at: new Date().toISOString(),
    };
    await storage.put("run", failedState);
    await container.destroy().catch(() => undefined);
    await postCallback(secret, failedState, fetchImpl).catch(() => undefined);
    return failedState;
  } finally {
    await storage.deleteAlarm().catch(() => undefined);
    await container.destroy().catch(() => undefined);
  }
}

export async function stopSandbox(
  container: ContainerHandle | undefined,
  storage: StorageLike,
): Promise<RunState | null> {
  let current = (await storage.get<RunState>("run")) ?? null;
  if (current?.status === "running") {
    current = { ...current, status: "stopped", finished_at: new Date().toISOString() };
    await storage.put("run", current);
  }
  await storage.deleteAlarm().catch(() => undefined);
  if (container) {
    await container.destroy().catch(() => undefined);
  }
  return current;
}

export async function handleSandboxAlarm(
  container: ContainerHandle | undefined,
  storage: StorageLike,
  secret: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const current = await storage.get<RunState>("run");
  if (!current || current.status !== "running") return;
  const timedOut: RunState = {
    ...current,
    status: "timed_out",
    error: `Sandbox exceeded max_duration_sec (${current.max_duration_sec}s) and was terminated`,
    finished_at: new Date().toISOString(),
  };
  await storage.put("run", timedOut);
  if (container) {
    await container.destroy().catch(() => undefined);
  }
  await postCallback(secret, timedOut, fetchImpl).catch(() => undefined);
}
