# Roadmap

Each step is one small PR with tests and, where it applies, a benchmark against a budget in
[ARCHITECTURE.md](ARCHITECTURE.md).

## Shipped in v0.1.0

- **Local daemon:** SQLite event log, live sessions, `snxw connect` for Claude Code, Codex, Cursor and OpenCode, and the
  [Tern plugin](integrations/tern/README.md).
- **MCP:** ten local tools over stdio and Streamable HTTP (`POST /mcp`).
- **Local handoffs:** structured, redacted records with leases, a CLI, a Markdown mirror and a bar in the local UI.
- **Cloud control plane (`edge/`, `web/`):** cards with dependencies, review inbox, standards, schedules, projects, notes,
  ops feed, ship matrix, and URL clip-to-note.
- **Sandbox runner (`sandbox/`):** optional Cloudflare Containers with a time limit. It checks out the repository only.
- **Install:** release archives for Linux, macOS and Windows, a checksum-verified install script, and automatic
  deploys of `edge/` and `web/` from `main`.

## Shipped after v0.1.0

- **Company tasks:** repeating office work for several companies, with tests to pass or fail.
- **Team access:** one-time sign-in links and a view per person: own work, all company tasks, or the full board.

## Next

- Start the chosen agent inside the sandbox, with scoped credentials, and return its diff.
- Report Codex and Cursor sessions automatically instead of through MCP calls only.
- Benchmarks in CI for every budget in [ARCHITECTURE.md](ARCHITECTURE.md).

The phases below are the original plan, kept for context.

## Phase 1: agent fleet cockpit (v0.1, "try it in 60 seconds")

1. Repo skeleton: Go module, `cmd/snxw`, CI (build, test, `go vet`, race detector), release config.
2. Daemon core: token auth, `127.0.0.1` bind, SQLite WAL event log, `POST /v1/events`, `GET /v1/stream` with
   `Last-Event-ID` resume and snapshots.
3. Fold engine: session state machine, coalesced 4 Hz deltas, `waiting_for_you` detection, secret redaction.
4. Claude Code adapter + `snxw connect claude` (merges HTTP hooks into settings without clobbering existing ones,
   with a backup and `snxw disconnect claude`).
5. Web UI: sessions grouped by status ("needs you" first), detail timeline with history paging, `j`/`k`/`w`/`/`,
   desktop notifications. Done in PR #4; a `⌘K` command palette moves to Phase 2.
6. Codex adapter (MCP tool hooks) + `snxw connect codex`.
7. OpenCode adapter (`/event` SSE) + `snxw connect opencode`.
8. ~~MCP server: `list_sessions`, `get_session`, `whats_running`, `notify_me`.~~ Done: `snxw mcp` over stdio,
   plus `search_feed` and `snxw_ingest`, and Streamable HTTP at `POST /mcp`.
9. Tag v0.1 with binaries and checksums for Linux, macOS and Windows. Benchmarks for every budget in CI are still open.

## Phase 2: the board

The cockpit shows what agents are doing. The board adds what they should be doing: a Kanban view of work, with
agents as the workers on it.

**A card is a unit of work, not a session.** Sessions attach to a card as its runs, so one task can show three
attempts by two agents. A session that starts without a card gets one automatically, so nothing is off the board.

Columns, in order: Triage, Todo, Ready, Running, Blocked, Review, Done (Archived is a filter, not a column).
People can drag cards between Triage, Todo, Ready, Blocked and Done. Running and Review are set only by events: a
run starting, or an agent handing the card back for review (from Phase 3 also a PR opening).

1. **Column view over existing state.** Show today's sessions as auto-cards: `running` goes to Running,
   `waiting_for_you` to Blocked, `done` to Done, `failed` to Blocked with the error. Same stream, same budgets.
2. **Cards people create.** `POST /v1/cards`, a quick-add box per column, `snxw card add`, title and description,
   labels, assignee (an agent such as `claude` or `codex`, or a person). Drag moves follow the allow-list above.
3. **Comments and attention.** Comments on a card go to its agent: shown in its next session through the MCP server
   (`get_card`, `add_comment`) and the Claude Code hook. An attention bar counts cards that are blocked or
   waiting for you, first in the list.
4. **Dependencies, run history and logs.** A card can be blocked by other cards and cannot go to Ready while any
   of them is open. Parent and child cards only group work and never block it.
   The card detail shows every run with its agent, duration, cost and log.
5. **Several boards.** One per project or team, with a switcher, search and filters (assignee, label, archived), and
   bulk complete or archive.
6. **Dispatch.** v0.1.0 can start an optional sandbox for a Ready card, which checks out the repository. Starting the
   agent inside it is next.

## Phase 3: GitHub and CI inbox

- Link sessions and cards to branches, PRs and check runs automatically; a PR in review moves its card to Review,
  a merge moves it to Done.
- Inbox of PRs, reviews, failing checks and deploys across all your repos and orgs, keyboard-first.
- GraphQL batching, ETag polling within `X-Poll-Interval`, webhook mode when self-hosted.
- TUI (`snxw tui`) on the same stream.

## Phase 4: one feed through MCP

- snxwboard as an MCP client: add any MCP server (Sentry, Linear, Vercel, Cloudflare, Slack, …) and map its
  tools to feed items on a schedule.
- Unified timeline and search across agents, GitHub and MCP feeds.
- Optional end-to-end encrypted sync relay for multiple machines.
