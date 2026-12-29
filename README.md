# snxwboard

**Keep the decisions. Delegate the grind.**

[![ci](https://github.com/SnxwFairies-Innovations-Private-Limited/snxwboard/actions/workflows/ci.yml/badge.svg)](https://github.com/SnxwFairies-Innovations-Private-Limited/snxwboard/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Open-source decision cockpit for Claude Code, Codex, Cursor, and OpenCode across your laptop, workstations, and VMs. Keep using the agents you already use — only decisions that need you land in one calm Review Inbox.

- → **Connect** Claude Code, Codex, Cursor & OpenCode across your laptop, workstations & VMs in 15 seconds (`snxw login`).
- → **One AI builds, another checks** — only what needs your decision lands in one calm Review Inbox.
- → **Press `a` to approve, `f` to revise** — every repeated mistake can become a permanent rule (`snxw://standards`).
- → **Agents can never self-approve** (`403` fail-closed) — `main` stays yours.

## Start in 15 seconds

### Hosted (instant, free)

1. Sign in with Google or GitHub at [snxwboard.app](https://snxwboard.app).
2. Connect your machine and start syncing:

```sh
curl -fsSL https://snxwboard.app/install.sh | sh && "$HOME/.local/bin/snxw" login
"$HOME/.local/bin/snxw" up      # leave running for live sync & hooks
```

### Local-only

```sh
curl -fsSL https://snxwboard.app/install.sh | sh
"$HOME/.local/bin/snxw" up
```

Leave `snxw up` running in that terminal. In another terminal:

```sh
"$HOME/.local/bin/snxw" open
```

No API keys or env vars to copy-paste. `snxw login` opens your browser to approve the machine and auto-detects Claude Code, Codex, Cursor, and OpenCode. Claude Code sessions sync automatically via HTTP hooks; Codex, Cursor, and OpenCode connect through MCP tools (OpenCode also streams live events when `OPENCODE_SERVER_URL` is set). Hosted MCP endpoint: `https://mcp.snxwboard.app/mcp`.

## Why snxwboard

- **Outbound-only, zero open ports.** One small Go binary and one SQLite WAL file bind `127.0.0.1`, reject non-loopback `Host`/`Origin` headers (DNS-rebinding defence), and sync outbound over signed gzip + SSE to Cloudflare Workers (`edge/`) with zero exposed ports.
- **Human-paced Review Inbox.** Configurable `MAX_NEEDS_YOU` WIP cap pauses new agent `claim_lease` calls when your queue fills, with one-tap `Approve`, `Revise`, `Snooze 2h`, and `Revert`.
- **Fail-closed 403 governance & dependency frontier.** Builders can never approve their own cards or write `snxw://standards`, and `card_dependencies` blocks downstream claims until prerequisite cards are `done`.
- **No telemetry.** None, not even opt-out. Cloud sync is completely off unless explicitly configured.
- **Secrets stay out.** API keys, tokens, passwords and `.env` values in tool input are redacted before anything
  is stored or forwarded.
- **Never slows your agent.** Claude Code pushes lifecycle events over native HTTP hooks with a 2 s timeout;
  OpenCode streams live bus events asynchronously over SSE when `OPENCODE_SERVER_URL` is set; Codex, Cursor and OpenCode
  connect to the board's MCP tools over Streamable HTTP `POST /mcp`. If snxwboard is down, your agents carry on.
- **Local handoffs.** One agent leaves structured, redacted context and another picks it up, with no nested agents.
- **Keyboard-first.** `j`/`k` to move, `a` approve, `f` revise, `z` snooze 2h, `u` revert, `/` command palette.

**Latest release: `v0.2.0`** (adds `snxw login`; see the [releases page](https://github.com/SnxwFairies-Innovations-Private-Limited/snxwboard/releases) for the current build). [ROADMAP.md](ROADMAP.md) lists what shipped and what comes next.

## Local daemon quick start

```sh
curl -fsSL https://snxwboard.app/install.sh | sh
"$HOME/.local/bin/snxw" up                  # daemon on 127.0.0.1:7766; leave it running
```

In another terminal, connect the agents you use:

```sh
"$HOME/.local/bin/snxw" connect claude      # HTTP hooks in ~/.claude/settings.json (reports sessions automatically)
"$HOME/.local/bin/snxw" connect codex       # MCP server in ~/.codex/config.toml
"$HOME/.local/bin/snxw" connect cursor      # MCP server in ~/.cursor/mcp.json
"$HOME/.local/bin/snxw" connect opencode    # MCP server in ~/.config/opencode/opencode.json
"$HOME/.local/bin/snxw" open                # the board in your browser, signed in
```

The installer supports Linux and macOS on amd64 and arm64. It checks the archive against the release's `checksums.txt`
and puts `snxw` in `~/.local/bin`. Set `SNXW_INSTALL_DIR` to use another directory, or `SNXW_VERSION=v0.2.0` to pin a
release. Windows builds are on the [releases page](https://github.com/SnxwFairies-Innovations-Private-Limited/snxwboard/releases).

To build from source with Go 1.26.12 or newer:

```sh
go install github.com/snxwfairies/snxwboard/cmd/snxw@latest
```

What each connector does (and does not do):

- **Claude Code (`snxw connect claude`):** installs native HTTP hooks into `~/.claude/settings.json`. New Claude Code
  sessions automatically push lifecycle and tool events and appear on the board.
- **Codex (`snxw connect codex`):** registers `[mcp_servers.snxwboard]` (`POST /mcp`) in `~/.codex/config.toml` so
  Codex can call snxwboard MCP tools (`whats_running`, `list_sessions`, `get_session`, `search_feed`, `notify_me`,
  `snxw_ingest`, and the handoff tools). Registering the MCP server does **not** automatically push Codex session events to the board; Codex
  only appears on the board when it explicitly calls `snxw_ingest` (or `snxw emit` / `POST /v1/events`).
- **Cursor (`snxw connect cursor`):** registers `mcpServers.snxwboard` (`POST /mcp`) in `~/.cursor/mcp.json`, or in
  `DIR/.cursor/mcp.json` with `--project DIR`. Like Codex, Cursor gets the MCP tools; its sessions are not reported
  automatically.
- **OpenCode (`snxw connect opencode`):** registers `mcp.snxwboard` (`POST /mcp`) in
  `~/.config/opencode/opencode.json` so OpenCode can call snxwboard MCP tools. Registering the MCP server alone does
  **not** stream OpenCode sessions to the board; live OpenCode sessions appear automatically only when `snxw up` is
  started with `OPENCODE_SERVER_URL` pointing at `opencode serve` (plus `OPENCODE_SERVER_PASSWORD` if auth is enabled).

[Tern](integrations/tern/README.md) users can also install a plugin that shows the agents that need them beside the shell.

`snxw disconnect <claude|codex|cursor|opencode>` removes the integration cleanly without clobbering other settings, and every
connector keeps a one-time `.snxw.bak` backup of the original file.

### Multi-profile and custom config directories

- **Claude Code:** `snxw connect claude --project DIR` limits hooks to one project (`DIR/.claude/settings.local.json`).
  To wire multiple Claude Code profiles independently, pass `--config-dir DIR` or set `CLAUDE_CONFIG_DIR`:
  ```sh
  snxw connect claude --config-dir ~/.claude-work
  CLAUDE_CONFIG_DIR=~/.claude-personal snxw connect claude
  ```
- **Codex:** pass `--config-dir DIR` or set `CODEX_HOME` (defaults to `~/.codex/config.toml`).
- **Cursor:** pass `--config-dir DIR` (defaults to `~/.cursor/mcp.json`) or `--project DIR`.
- **OpenCode:** pass `--config-dir DIR` or set `XDG_CONFIG_HOME` (defaults to `~/.config/opencode/opencode.json`).
  To also stream live OpenCode bus events into the daemon fold engine, start `snxw up` with
  `OPENCODE_SERVER_URL=http://127.0.0.1:4096` (and `OPENCODE_SERVER_PASSWORD` if `opencode serve` requires a bearer token).

Anything else can post events too:

```sh
snxw emit note '{"text":"shipping v2"}'   # or POST /v1/events with the token
```

### Let an agent act on the board

The daemon serves the same MCP tools over two transports:

- **Streamable HTTP (`POST /mcp`):** served directly by `snxw up` behind the daemon bearer token, supporting single
  JSON-RPC requests, batches, notifications (`202 Accepted`), and the `MCP-Protocol-Version` header. `snxw connect codex`,
  `snxw connect cursor` and `snxw connect opencode` configure this automatically.
- **stdio (`snxw mcp`):** serves the same board over newline-delimited JSON-RPC for stdio MCP hosts:
  ```sh
  claude mcp add snxwboard -- snxw mcp
  ```

Tools: `whats_running` (what is in flight, what is blocked on you), `list_sessions`, `get_session`,
`search_feed`, `notify_me` (ask the human), `snxw_ingest` (record your own events), and the four handoff tools below. An agent that calls
`whats_running` before it starts knows which repos another session already has open.

### Hand work from one agent to another

A handoff is a small record of what is done, what remains, what was tried and rejected, and how the work was verified.
It lives in the local SQLite file, and secrets are redacted before it is stored.

| MCP tool | CLI | What it does |
|---|---|---|
| `create_handoff` | `snxw handoff create` | Saves the record; `repo` and `title` are required |
| `list_handoffs` | `snxw handoff list` | Lists open and claimed handoffs first |
| `pickup_handoff` | `snxw handoff pickup <id> --agent <name>` | Claims a time-limited lease, so two agents cannot take the same work |
| `complete_handoff` | `snxw handoff complete <id> --agent <name>` | Marks it done and releases the lease |

```sh
snxw handoff create --repo api --title "Finish cursor resume" --from claude --to codex \
  --session "$SESSION_ID" --remaining "Add the reconnect test" --mirror-dir .
```

- `--mirror-dir` also writes a redacted Markdown copy to `.snxw/handoffs/<id>.md` in that repository.
- With `from_session` set, picking up a handoff also returns that session's recent events. The next agent reads the
  detail only when it needs it.

### Optional hosted control plane sync

Cloud sync is **off by default** and activates only when all five environment variables are set before running `snxw up`:

| Variable | Purpose |
|---|---|
| `SNXW_CLOUD_URL` | Base URL of your hosted control plane (e.g. `https://board.example.com`) |
| `SNXW_CLOUD_TOKEN` | Bearer token for `POST /v1/presence`, `GET /v1/inbox/stream`, and `POST /v1/messages/:id/ack` |
| `SNXW_OPS_SECRET` | Shared HMAC-SHA256 secret for `POST /v1/ops/events` |
| `SNXW_HANDLE` | Agent handle on the control plane (e.g. `@builder-1`) |
| `SNXW_MACHINE_ID` | Stable machine identifier included in presence and ops events |

Outbound batches are redacted via `internal/redact`, gzip-compressed, and signed with HMAC-SHA256 over
`"<timestamp>.<rawBody>"` (`x-ops-timestamp`, `x-ops-signature: sha256=<hex>`). Inbound messages on
`GET /v1/inbox/stream` resume via `Last-Event-ID`, redact before local storage, ingest into SQLite, and ack as
`claimed`. The bridge uses a bounded non-blocking queue and backs off on failure so it never slows local ingest.

### Environment variables

- `SNXW_HOME` — daemon data directory (default: `<user config dir>/snxw`)
- `SNXW_ADDR` — daemon listen address (default: `127.0.0.1:7766`)
- `SNXW_ALLOW_REMOTE=1` — opt in to binding non-loopback addresses and accepting non-loopback `Host`/`Origin` headers
- `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_CONFIG_HOME` — agent config directory overrides
- `OPENCODE_SERVER_URL`, `OPENCODE_SERVER_PASSWORD` — optional OpenCode SSE subscriber settings
- `SNXW_CLOUD_URL`, `SNXW_CLOUD_TOKEN`, `SNXW_OPS_SECRET`, `SNXW_HANDLE`, `SNXW_MACHINE_ID` — optional cloud sync bridge

## Cloud control plane (optional)

[`edge/`](edge/README.md) is a Cloudflare Worker with D1 and one Durable Object. It holds cards, messages, standards,
schedules and notes for several machines, and it runs on the Cloudflare Free plan ($0/mo). [`web/`](web/README.md) is
its cockpit; try it in Demo Mode at [snxwboard.app](https://snxwboard.app).

### Clip a URL to a note

`POST /v1/notes/clip`, the `clip_url` MCP tool, and the **Clip URL -> Note** form in Workspace save a public article as a
note. [webxtract](https://github.com/taehnkim/webxtract) extracts the title, authors, date and text without calling an LLM.

- Only public `https://` pages are fetched. IP addresses, local names, custom ports and redirects to them are refused.
- Pages are limited to 1 MiB and saved text to 32 KiB. Very short pages may not be recognised as articles.
- Extraction takes roughly 20 to 200 ms of CPU. That is over the 10 ms per request on Workers Free, so large pages can
  fail there. Workers Paid has room for them.

### Cloudflare Containers sandbox runner

[`sandbox/`](sandbox/wrangler.jsonc) is a separate Worker that starts one isolated container per card, up to
8 vCPU, 24 GiB of memory and 40 GB of disk. It needs Workers Paid and bills for usage, so nothing in `edge/` depends on it.

**In `v0.1.0` the runner clones the repository and reports back. It does not start the coding agent yet.** The chosen
agent and prompt are recorded on the run.

- Only owners and admins can dispatch, with `POST /v1/cards/:id/dispatch` or the `dispatch_card` MCP tool. `list_runs` and
  `stop_run` cover the rest.
- Each run has a hard time limit of at most 30 minutes. A Durable Object alarm destroys the container at the limit, even
  if the run hangs.
- Requests between the two Workers are signed with HMAC-SHA256.

The runner has no public address by default (`workers_dev` is off). To set it up, first add a custom domain you own to
[`sandbox/wrangler.jsonc`](sandbox/wrangler.jsonc):

```jsonc
"routes": [{ "pattern": "sandbox.example.com", "custom_domain": true }]
```

Then deploy it and give both Workers the same secret. `SANDBOX_DISPATCH_URL` is that domain:

```sh
cd sandbox && bun install && bunx wrangler deploy
bunx wrangler secret put SANDBOX_DISPATCH_SECRET
cd ../edge
bunx wrangler secret put SANDBOX_DISPATCH_SECRET
bunx wrangler secret put SANDBOX_DISPATCH_URL
```

`SANDBOX_CALLBACK_URL` in [`edge/wrangler.jsonc`](edge/wrangler.jsonc) is where the runner reports back. If you host your
own edge, change it to `https://<your-edge-host>/v1/sandbox/callback`. Until all three values are set on `edge/`,
dispatch answers `501 sandbox_not_configured`.

`repo` must be a public GitHub repository, as `owner/name` or its `https://github.com/` address.

## How it works

Agents push events to the daemon over HTTP. The daemon redacts them, appends them to a SQLite log and folds them
into per-session state. The board holds one SSE stream and receives a snapshot, then small patches at most four
times a second. Details and performance budgets are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first. Report security issues
privately, as described in [SECURITY.md](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE).
