# Architecture

snxwboard is a local daemon (`snxw`) that receives events from coding agents and developer services, folds them
into per-session state, and streams small deltas to the UIs (web, TUI, CLI) and to MCP clients.

```
 Claude Code ──HTTP hook POST──┐
 Codex, Cursor ──MCP tools─────┤                 ┌── web UI (SSE)
 OpenCode ────SSE /event───────┼──► snxw daemon ─┼── TUI (SSE)
 any script ──snxw emit / HTTP─┤   ingest → log  ├── CLI (HTTP, --json)
 GitHub ──GraphQL + ETag poll──┤   fold → state  └── MCP server (stdio + streamable HTTP)
 other MCP servers (client)────┘   SQLite (WAL)
```

## Design rules

1. **Never slow or break an agent.** Ingest endpoints answer `204` after an in-memory append and never block on
   disk, network or locks. Hooks are configured with short timeouts and the default `onFailure: continue`, so a
   stopped daemon is a non-blocking error, not a stuck agent.
2. **Local-first, private by default.** Binds `127.0.0.1` only, and wraps every HTTP route in a loopback guard that
   rejects non-loopback `Host` and `Origin` headers (DNS-rebinding defence) unless the user explicitly opts in with
   `SNXW_ALLOW_REMOTE=1`. Every API and MCP request needs the per-install token from `~/.config/snxw/token` (0600).
   No telemetry of any kind. Secrets in captured tool input (keys, tokens, `.env` values, `Authorization` headers,
   high-entropy strings) are redacted at ingest, before storage or optional cloud forwarding. Prompt text and file
   contents are off by default and kept only if the user opts in per source.
3. **Push, never poll, between our own processes.** UIs and MCP clients hold one SSE stream each.
4. **Measured, not claimed.** The budgets below are targets. CI benchmarks that enforce them are still on the roadmap.

## Runtime

- **Go**, one static binary for macOS, Linux and Windows, with the web UI embedded (`embed.FS`). Pure-Go SQLite
  (`modernc.org/sqlite`), so no cgo is needed to cross-compile.
- **Why Go:** small resident memory for an always-on daemon, fast cold start for the CLI and for the
  command-hook fallback, and trivial cross-compilation. Claude Code (HTTP hooks) and Codex (MCP tool hooks)
  never spawn our process per event, so spawn time only matters for that fallback.
- **Web UI:** three static files (HTML, CSS, plain JS) embedded in the binary with `go:embed`: no framework, no
  build step, 9 KB gzipped. It renders the state the daemon already folded, so the client does no data joining. It
  reads the stream with `fetch` rather than `EventSource`, so the token travels in the `Authorization` header and
  never in a URL or cookie; `snxw open` passes it in the URL fragment, which never reaches the server. Agent output
  is inserted as text nodes only, under a `default-src 'none'; script-src 'self'` CSP.

## Data model

- `events`: append-only log. `(seq INTEGER PRIMARY KEY, ts, source, session, kind, body BLOB)`, where the body
  is compact JSON. `seq` is the single cursor everything resumes from.
- `sessions`: folded state per agent session: agent, repo, cwd, branch, status
  (`running | waiting_for_you | idle | done | failed`), current tool, counts, model, tokens and cost if reported,
  linked PR and CI state, `updated_seq`.
- `prs`, `checks`: GitHub state, keyed by `repo#number` and head SHA, with the ETag of the last fetch.
- `handoffs`: structured records passed between agents: repo, title, summary, remaining and rejected work, verification,
  files, `from_session`, status (`open | claimed | done`), lease holder and expiry, `version`.
- Retention: raw high-frequency events (every tool call) are compacted after 7 days into per-session
  summaries. Folded state is kept until the user deletes it.

## Ingest adapters

| Source | Mechanism | Process spawn per event |
|---|---|---|
| Claude Code | `type: "http"` hooks POST the hook JSON to `http://127.0.0.1:7766/v1/hooks/claude`: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, Notification, Stop, SubagentStop, SessionEnd. Supports multiple profiles via `--config-dir` or `CLAUDE_CONFIG_DIR`, or per-project via `--project`. | none |
| Codex | `snxw connect codex [--config-dir DIR]` (or `CODEX_HOME`) merges `[mcp_servers.snxwboard]` pointing at `POST /mcp` into `config.toml` with one-time backup and `0600` atomic writes. Registers MCP tools (including `snxw_ingest`); does not push session lifecycle hooks automatically. | none |
| Cursor | `snxw connect cursor [--project DIR \| --config-dir DIR]` merges `mcpServers.snxwboard` pointing at `POST /mcp` into `mcp.json`. Registers MCP tools; does not push session lifecycle events. | none |
| OpenCode | `snxw connect opencode [--config-dir DIR]` (or `XDG_CONFIG_HOME`) merges `mcp.snxwboard` into `opencode.json` for MCP tools. Live OpenCode sessions stream automatically only when `OPENCODE_SERVER_URL` (and optional `OPENCODE_SERVER_PASSWORD`) is set, subscribing to `GET /event` (SSE) with exponential backoff and folding bus events asynchronously. | none |
| Anything else | `snxw emit` CLI, or `POST /v1/events` | caller's choice |
| GitHub | *(planned)* GraphQL batch per repo for PRs + check rollups, REST events with `If-None-Match`; honours `X-Poll-Interval`; webhooks when self-hosted with a public URL | n/a |
| MCP servers | *(planned)* snxwboard as an MCP **client**: user-listed external MCP servers polled through their tools on a schedule and mapped to feed items | n/a |

Fold rules turn adapter events into session state. Example: Claude `Notification` with a permission prompt, or
`Stop` with no follow-up, sets `waiting_for_you` and triggers a desktop notification.

## Wire protocol (daemon → clients)

- `GET /v1/stream` (SSE). Each message is `id: <seq>` plus one JSON patch of folded state:
  `{"t":"s","id":"<session>","p":{"status":"running","tool":"Bash"}}`. Only changed fields are sent.
- **Resume:** the client sends `Last-Event-ID`. The daemon replays deltas after that `seq`, or sends a snapshot
  if the gap is past compaction.
- **Coalescing:** tool-call bursts (an agent can fire dozens per second) are folded on the daemon and flushed to
  clients at most 4 times a second per session. Clients never see raw hook traffic.
- **Idle cost:** a comment-only heartbeat every 25 s (`:\n`, 2 bytes plus framing) keeps proxies from closing the
  stream.
- **Compression:** snapshots and static assets are compressed (brotli for assets, gzip for snapshots). Small
  deltas are sent uncompressed, because per-message compression on SSE costs more than it saves under
  ~200 bytes.
- **Same API for everyone:** web UI, TUI, `snxw --json` and the MCP server read the same endpoints.

## MCP server

Both `snxw mcp` (stdio) and `POST /mcp` (Streamable HTTP, behind the daemon bearer-token middleware) share the same
`mcpboard.Server` JSON-RPC dispatch and tool handlers (`initialize`, `tools/list`, `tools/call`, `ping`).

- `snxw mcp` speaks newline-delimited JSON-RPC over stdio and reads the daemon's HTTP surface rather than opening SQLite
  a second time.
- `POST /mcp` serves directly in-process via `localMCPBackend`, handling single JSON-RPC requests (`200 OK`), batch arrays,
  notifications (`202 Accepted` with empty body), and returning `MCP-Protocol-Version` on every response.

Tools: `snxw_ingest`, `list_sessions`, `get_session`, `search_feed`, `notify_me` (an agent can ask for the human's
attention), `whats_running` (summary for an agent deciding whether to touch a repo another agent is editing), and
`create_handoff`, `list_handoffs`, `pickup_handoff` and `complete_handoff`.

## Local handoffs

Agents exchange context through the daemon instead of starting each other. `internal/store/handoffs.go` holds the records
and `internal/server/handoffs.go` serves them at `/v1/handoffs`, over MCP and to `snxw handoff`.

- **Leases:** a pickup is one update conditional on `version`. Two agents racing for a
  handoff get one success and one conflict. An expired lease can be claimed again.
- **Pull, not push:** a handoff stores `from_session`, not a transcript. Pickup returns that session's recent events.
- **Redaction:** fields pass through `internal/redact` before they reach SQLite or the Markdown mirror
  (`.snxw/handoffs/<id>.md`, written atomically and only when `mirror_dir` is given).

## Performance budgets

| Budget | Target |
|---|---|
| Ingest latency, p99, `POST /v1/hooks/claude` on loopback | < 2 ms |
| Ingest throughput | ≥ 20,000 events/s on one core |
| Daemon resident memory, idle with 50 sessions | < 30 MB |
| Idle stream bytes per client per hour | < 1 KB |
| Delta size, median | < 120 bytes |
| Web UI first load (gzip, all JS + CSS) | < 60 KB |
| GitHub requests per watched repo per hour with no changes | ≤ 4 that count against the rate limit (304s are free) |
| CLI cold start (`snxw status`) | < 15 ms |

## Optional cloud sync bridge

The daemon can optionally bridge local sessions and events to a hosted control plane (for example a Cloudflare Worker +
D1 + Durable Object deployment). It is **completely disabled by default** unless all five variables are set:
`SNXW_CLOUD_URL`, `SNXW_CLOUD_TOKEN`, `SNXW_OPS_SECRET`, `SNXW_HANDLE`, and `SNXW_MACHINE_ID`.

- **Outbound presence (`POST /v1/presence`):** periodic heartbeats authenticated with `Authorization: Bearer <token>`,
  reporting `handle`, `machine_id`, derived `status` (`online | running | waiting_for_you`), and active `repo`/`branch`.
- **Outbound ops events (`POST /v1/ops/events`):** batched folded events queued via a bounded, non-blocking outbox
  (`OnFlush` never blocks SQLite commits or HTTP ingest). Every batch is redacted via `internal/redact`, split to stay
  within the 500-event and 1 MiB caps, gzip-compressed (`Content-Encoding: gzip`), and signed with
  `HMAC-SHA256(SNXW_OPS_SECRET, "<unix-seconds>." + rawBody)` in `x-ops-timestamp` and
  `x-ops-signature: sha256=<hex>`.
- **Inbound inbox (`GET /v1/inbox/stream?handle=...`):** SSE consumer authenticated with `Authorization: Bearer <token>`,
  resuming with numeric `Last-Event-ID`, ignoring non-message broadcasts (`presence`, `card`, `ops`), redacting and
  ingesting received messages into the local store, and acknowledging them via `POST /v1/messages/:id/ack` with
  `{"status":"claimed"}`. If local ingest fails for a frame, the consumer aborts the current stream without advancing
  `Last-Event-ID` and reconnects with backoff so the failed frame is redelivered rather than skipped.
- **Resilience & safety:** exponential backoff with bounded retries of the same event IDs on transient `/v1/ops/events`
  failures (including failed halves of split batches), distinct handling for permanent 4xx rejections (split on 413,
  drop with a counted warning on 400/single-event 413), bounded in-memory queue dropping oldest first with a
  rate-limited counted warning; bearer tokens and HMAC secrets are never logged.

## Cloud control plane

`edge/` is one Worker (Hono) with D1 and a `WorkspaceHub` Durable Object for SSE and presence. It stays deployable on the
Cloudflare Free plan, so it has no `containers` binding. `web/` is a static React app on Cloudflare Pages.

- **URL clipping (`edge/src/clip.ts`):** validates the address and every redirect, allows two redirects, eight seconds and
  1 MiB, then extracts text with `webxtract`. The package reads its model file through `node:fs`, which a Worker does not
  have. `edge/wrangler.jsonc` maps that import to `edge/src/shims/webxtract-fs.ts`, which returns the bundled file. The
  package is loaded on first use, so a failure there cannot stop the Worker from starting.
- **Company tasks (`edge/src/tasks.ts`, `recurrence.ts`):** separate from cards. The next occurrence of a repeating task
  has an id built from the first task and the date, so a repeated request cannot create it twice. `web/` holds a copy of
  `recurrence.ts` for Demo Mode and the calendar; a test keeps both identical.
- **Team access (`edge/src/team.ts`, `auth.ts`):** `identities.board_view` is checked against a path allowlist before any
  handler runs, so a new route is hidden from limited views until it is added. The hub sends those views only
  `company_tasks` events.
- **Sandbox dispatch (`edge/src/sandbox.ts`):** an owner or admin moves a card to `running` and creates a `sandbox_runs`
  row. The signed callback moves the card to `review`, `ready` or `blocked`. A finished run ignores repeated callbacks.
- **Sandbox runner (`sandbox/`):** a separate Worker with one `AgentSandbox` Durable Object and container per run. The
  container is destroyed when the run ends, when it is stopped, or by an alarm at its time limit (30 minutes at most).
  In v0.1.0 it clones the repository and reports back; it does not start an agent.
