# snxwboard web

MIT-licensed web control surface for **snxwboard** — built with React 19, Vite 6, Tailwind CSS 4,
and TypeScript. Talks directly to the hosted control plane in [`edge/`](../edge/README.md).

## Surfaces

- **Review Inbox:** Mobile-first decision queue for cards in `review` (`Needs You`). Supports
  one-tap **Approve**, **Revise** (with inline feedback and optional **Promote feedback to
  Standard**), and **Revert**, plus collapsible diff previews and agent run summaries.
- **Delivery Board & Thread Composer:** Five-column board (`Ready`, `Running`, `Blocked`,
  `Needs You`, `Shipped`) mapped to the edge card lifecycle (`triage`/`todo`/`ready`, `running`,
  `blocked`, `review`, `done`), paired with an `@handle` and `/command` (`/build`, `/review`,
  `/test`, `/ship`) thread composer.
- **Tasks (company tasks):** office work across several companies as a list, board or calendar, with repeating dates,
  steps, updates, compliance presets, a WhatsApp list, CSV export and backups. **Team** decides what each person sees
  and creates their one-time sign-in link.
- **Team page (`/team`):** where those links open. It shows a person their own work in large text (To do, To test, Done),
  or all company tasks, or the full board, depending on their access.
- **Live Fleet & Schedules:** Real-time presence grid for connected machines and agent handles
  (such as `@builder-1`, `@reviewer`, or adapters for Claude Code, Codex, Cursor, and OpenCode) with stale
  detection, plus a five-field UTC Cron-as-Message schedule manager.
- **Standards & Settings:** Browse, add, and export `snxw://standards` (CSV/JSON), configure the
  edge API URL, bearer token or Cloudflare Access cookie mode, optional local daemon URL, or run in
  zero-config **Demo Mode**.
- **Command Palette & Quick Capture:** Jump across surfaces and records (`Ctrl+K` / `Cmd+K` / `/`)
  or dispatch `@handle /command task` (`Q`).

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `Cmd+K` / `Ctrl+K` / `/` | Open Command Palette |
| `Q` | Open Quick Capture |
| `j` / `k` | Navigate Review Inbox cards |
| `a` | Approve selected Review Inbox card |
| `f` | Open Revision feedback drawer on selected card |
| `u` | Revert selected card |
| `Esc` | Close active modal or feedback drawer |

## Run locally

Prerequisites: Bun `1.4.5+` and Node `24+` (for Vitest + `node:sqlite` in the contract test).

```sh
cd web
bun install
bun run dev
```

The app starts at `http://localhost:5173` in zero-config Demo Mode when no API URL is configured.

To connect it to a local edge Worker:

1. Start `edge/` locally with CORS configured for the web origin:

   ```sh
   cd edge
   bun install
   bun run db:migrate:local
   bun run identity -- --handle @owner --role owner > bootstrap.sql
   bunx wrangler d1 execute DB --local --file=bootstrap.sql
   printf 'CORS_ALLOWED_ORIGINS=http://localhost:5173\n' >> .dev.vars
   bun run dev
   ```

2. Open **Standards -> Connection & Sign-In** in the web app, enter `http://127.0.0.1:8787`, paste
   the bearer token printed by `bun run identity`, uncheck **Demo Mode**, and click **Save &
   Connect**.

## Test

```sh
cd edge && bun install --frozen-lockfile
cd ../web
bun install --frozen-lockfile
bun run typecheck       # tsc --noEmit
bun run test            # unit, browser security, WCAG AA contrast, and in-process edge contract tests
bun run test:unit       # unit, security, and contrast tests only
bun run test:contract   # real in-process web <-> edge contract test (uses edge/test/harness.ts + D1)
```

## Build

```sh
cd web
bun run build
```

Production assets are emitted to `web/dist/`:

- `dist/index.html` includes a strict `<meta http-equiv="Content-Security-Policy">` with no
  `'unsafe-inline'` or `'unsafe-eval'`.
- `dist/_headers` is copied from `public/_headers` with HTTP security headers including
  `Content-Security-Policy` (with `frame-ancestors 'none'`), `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, and `Permissions-Policy`.

Preview the built static bundle locally:

```sh
cd web
bun run preview
```

## Configure

| Setting | Description |
| --- | --- |
| **Edge API URL** | Base `https://` (or local `http://127.0.0.1` / `http://localhost`) URL of your `edge/` Worker, e.g. `https://api.example.com`. Can also be pre-filled at build time via `VITE_SNXWBOARD_API_URL`. |
| **Auth Mode** | `Authorization: Bearer` (token stored only in browser session memory/sessionStorage, sent exclusively in the `Authorization` header, never placed in URLs, logs, or rendered HTML) or `Cloudflare Access Cookie` (`credentials: "include"`). |
| **Identity Handle** | Your handle (e.g. `@owner`) used for SSE inbox replay (`GET /v1/inbox/stream?handle=@owner`) and outgoing messages. |
| **Local Daemon URL** | Optional local daemon address (default `http://127.0.0.1:7766`). |

### CORS requirement on `edge/`

When hosting the web app on a different origin from the API (for example `https://board.example.com`
talking to `https://api.example.com`), set `CORS_ALLOWED_ORIGINS` on the Worker to an explicit
comma-separated list of allowed origins:

```sh
cd edge
bunx wrangler secret put CORS_ALLOWED_ORIGINS
# Value: https://board.example.com
```

Wildcards (`*`) are rejected; origins not on the allowlist receive no CORS headers.

## Hosting as static files

`web/dist/` is a self-contained static SPA with no server-side runtime requirement.

- **Cloudflare Pages:**
  - Build command: `bun run build` (root directory `web`)
  - Output directory: `dist`
  - `dist/_headers` is applied automatically by Cloudflare Pages for strict CSP and security headers.
- **Any static host (object storage, CDN, or static web server):**
  - Upload the contents of `web/dist/`.
  - Serve `index.html` for `/` (and SPA fallback if routing subpaths).
  - Configure your HTTP server to send the response headers listed in `web/public/_headers`.

## License

MIT. See [LICENSE](../LICENSE).
