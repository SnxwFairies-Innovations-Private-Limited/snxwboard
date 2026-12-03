# snxwboard

**One live screen for every coding agent you run.**

[![ci](https://github.com/snxwfairies/snxwboard/actions/workflows/ci.yml/badge.svg)](https://github.com/snxwfairies/snxwboard/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

You have Claude Code in three terminals and lose track of which one is waiting for you. snxwboard shows every
session on one board: what each agent is doing right now, which tool it is running, which ones failed, and which
ones are blocked on you, sorted to the top.

- **Local-first.** One small Go binary and one SQLite file. It binds `127.0.0.1`, rejects non-loopback `Host`/`Origin`
  headers by default (DNS-rebinding defence), and needs a per-install token.
- **No telemetry.** None, not even opt-out. Cloud sync is completely off unless explicitly configured.
- **Secrets stay out.** API keys, tokens, passwords and `.env` values in tool input are redacted before anything
  is stored or forwarded.
- **Never slows your agent.** Claude Code talks to it over native HTTP hooks with a 2 s timeout, Codex and OpenCode
  connect over Streamable HTTP `POST /mcp`, and OpenCode events stream asynchronously over SSE. If snxwboard is
  down, your agents carry on.
- **Keyboard-first.** `j`/`k` to move, `w` for the next session waiting for you, `/` to filter.

> **Status: pre-alpha.** Claude Code (including multi-profile), Codex, OpenCode, Streamable HTTP + stdio MCP, and
> optional hosted control plane sync work today; see [ROADMAP.md](ROADMAP.md). Expect breaking changes before v0.1.

## Quick start

Needs Go 1.26.11 or newer (release binaries come with v0.1).

```sh
go install github.com/snxwfairies/snxwboard/cmd/snxw@latest
snxw up                  # daemon on 127.0.0.1:7766; leave it running
snxw connect claude      # adds HTTP hooks to ~/.claude/settings.json (backup kept)
snxw connect codex       # adds [mcp_servers.snxwboard] to ~/.codex/config.toml
snxw connect opencode    # adds mcp.snxwboard to ~/.config/opencode/opencode.json
snxw open                # the board in your browser, signed in
```

Start a Claude Code, Codex, or OpenCode session. It appears on the board. `snxw disconnect <claude|codex|opencode>`
removes the integration cleanly without clobbering other settings, and every connector keeps a one-time `.snxw.bak`
backup of the original file.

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
