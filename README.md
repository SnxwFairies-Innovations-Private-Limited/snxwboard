# snxwboard

**Keep the decisions. Delegate the grind.**

[![ci](https://github.com/snxwfairies/snxwboard/actions/workflows/ci.yml/badge.svg)](https://github.com/snxwfairies/snxwboard/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An open-source Go + Cloudflare decision cockpit for Claude Code, Codex, and OpenCode — protecting human attention, blocking self-approving agents (`403`), and turning your exact taste into permanent MCP standards (`snxw://standards`).

- **Outbound-only, zero open ports.** One small Go binary and one SQLite WAL file bind `127.0.0.1`, reject non-loopback `Host`/`Origin` headers (DNS-rebinding defence), and sync outbound over signed gzip + SSE to Cloudflare Workers (`edge/`) with zero exposed ports.
- **Human-paced Review Inbox.** Configurable `MAX_NEEDS_YOU` WIP cap pauses new agent `claim_lease` calls when your queue fills, with one-tap `Approve`, `Revise`, `Snooze 2h`, and `Revert`.
- **Fail-closed 403 governance & dependency frontier.** Builders can never approve their own cards or write `snxw://standards`, and `card_dependencies` blocks downstream claims until prerequisite cards are `done`.
- **No telemetry.** None, not even opt-out. Cloud sync is completely off unless explicitly configured.
- **Secrets stay out.** API keys, tokens, passwords and `.env` values in tool input are redacted before anything
  is stored or forwarded.
- **Never slows your agent.** Claude Code pushes lifecycle events over native HTTP hooks with a 2 s timeout;
  OpenCode streams live bus events asynchronously over SSE when `OPENCODE_SERVER_URL` is set; Codex and OpenCode
  connect to the board's MCP tools over Streamable HTTP `POST /mcp`. If snxwboard is down, your agents carry on.
- **Keyboard-first.** `j`/`k` to move, `a` approve, `f` revise, `z` snooze 2h, `u` revert, `/` command palette.

> **Status: pre-alpha.** Claude Code (including multi-profile), Codex, OpenCode, Streamable HTTP + stdio MCP, and
> optional hosted control plane sync work today; see [ROADMAP.md](ROADMAP.md). Expect breaking changes before v0.1.

## Quick start

Needs Go 1.26.11 or newer (release binaries come with v0.1).

```sh
go install github.com/snxwfairies/snxwboard/cmd/snxw@latest
snxw up                  # daemon on 127.0.0.1:7766; leave it running
snxw connect claude      # adds HTTP hooks to ~/.claude/settings.json (auto-reports sessions)
snxw connect codex       # registers [mcp_servers.snxwboard] in ~/.codex/config.toml (MCP tools only)
snxw connect opencode    # registers mcp.snxwboard in ~/.config/opencode/opencode.json (MCP tools only)
snxw open                # the board in your browser, signed in
```

What each connector does (and does not do):

- **Claude Code (`snxw connect claude`):** installs native HTTP hooks into `~/.claude/settings.json`. New Claude Code
  sessions automatically push lifecycle and tool events and appear on the board.
- **Codex (`snxw connect codex`):** registers `[mcp_servers.snxwboard]` (`POST /mcp`) in `~/.codex/config.toml` so
  Codex can call snxwboard MCP tools (`whats_running`, `list_sessions`, `get_session`, `search_feed`, `notify_me`,
  `snxw_ingest`). Registering the MCP server does **not** automatically push Codex session events to the board; Codex
  only appears on the board when it explicitly calls `snxw_ingest` (or `snxw emit` / `POST /v1/events`).
- **OpenCode (`snxw connect opencode`):** registers `mcp.snxwboard` (`POST /mcp`) in
  `~/.config/opencode/opencode.json` so OpenCode can call snxwboard MCP tools. Registering the MCP server alone does
  **not** stream OpenCode sessions to the board; live OpenCode sessions appear automatically only when `snxw up` is
  started with `OPENCODE_SERVER_URL` pointing at `opencode serve` (plus `OPENCODE_SERVER_PASSWORD` if auth is enabled).

`snxw disconnect <claude|codex|opencode>` removes the integration cleanly without clobbering other settings, and every
connector keeps a one-time `.snxw.bak` backup of the original file.

### Multi-profile and custom config directories

- **Claude Code:** `snxw connect claude --project DIR` limits hooks to one project (`DIR/.claude/settings.local.json`).
  To wire multiple Claude Code profiles independently, pass `--config-dir DIR` or set `CLAUDE_CONFIG_DIR`:
  ```sh
  snxw connect claude --config-dir ~/.claude-work
  CLAUDE_CONFIG_DIR=~/.claude-personal snxw connect claude
  ```
- **Codex:** pass `--config-dir DIR` or set `CODEX_HOME` (defaults to `~/.codex/config.toml`).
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
  JSON-RPC requests, batches, notifications (`202 Accepted`), and the `MCP-Protocol-Version` header. `snxw connect codex`
  and `snxw connect opencode` configure this automatically.
- **stdio (`snxw mcp`):** serves the same board over newline-delimited JSON-RPC for stdio MCP hosts:
  ```sh
  claude mcp add snxwboard -- snxw mcp
  ```

Tools: `whats_running` (what is in flight, what is blocked on you), `list_sessions`, `get_session`,
`search_feed`, `notify_me` (ask the human), and `snxw_ingest` (record your own events). An agent that calls
`whats_running` before it starts knows which repos another session already has open.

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

## How it works

Agents push events to the daemon over HTTP. The daemon redacts them, appends them to a SQLite log and folds them
into per-session state. The board holds one SSE stream and receives a snapshot, then small patches at most four
times a second. Details and performance budgets are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first. Report security issues
privately, as described in [SECURITY.md](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE).
