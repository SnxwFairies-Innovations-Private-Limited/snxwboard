# snxwboard edge

The MIT-licensed cloud control plane for **snxwboard**: a single Cloudflare Worker that serves
`api.snxwboard.app` and `mcp.snxwboard.app`. It runs on the Workers **Free** plan:

- Cloudflare Workers (Bun + TypeScript + Hono)
- Cloudflare D1 (SQLite)
- One Durable Object, `WorkspaceHub` (SQLite-backed, required on the Free plan)
- One Cloudflare Cron Trigger, once per minute

There is no tenant, company or handle baked into the code. Every identity, card, message, standard,
schedule and lease lives in D1 and is created by you.

---

## What is in here

```
edge/
  wrangler.jsonc            D1 binding DB, DO binding WORKSPACE_HUB, cron "* * * * *"
  migrations/0001_init.sql  identities, messages, cards, schedules, standards, ops_events, audit_events
  src/index.ts              Hono app, REST routes, auth wiring, scheduled() handler
  src/hub.ts                WorkspaceHub Durable Object: SSE replay + live tail + presence
  src/mcp.ts                POST /mcp Streamable HTTP JSON-RPC 2.0
  src/auth.ts               bearer-token hashing + Cloudflare Access JWT verification
  src/clip.ts               URL clip-to-note: safe fetch, webxtract extraction, note insert
  src/sandbox.ts            sandbox dispatch, signed runner callback, run list and stop
  src/shims/                serves webxtract's bundled model through node:fs inside the Worker
  src/ops.ts                HMAC-verified ops ingest (gzip/identity, 1 MB cap, 300 s replay window)
  src/core.ts               message writes, hub broadcast, audit helpers
  src/schedules.ts          cron-as-message evaluation
  src/http.ts               validation and response helpers
  test/                     Vitest suite (also runs under `bun test`)
  scripts/                  token and identity bootstrap helpers
```

`bun test` and `bunx vitest run` execute the same files. The tests use a real SQLite database through
a small D1 adapter (`test/d1.ts`), so `RETURNING`, `batch()` transactions and the migration are exercised
rather than mocked.

---

## Deploy (Free plan)

1. **Create the D1 database**

   ```sh
   cd edge
   bunx wrangler d1 create snxwboard
   ```

   Copy the returned `database_id` into `wrangler.jsonc` (it ships with a placeholder).

2. **Apply the migration**

   ```sh
   bun run db:migrate:remote
   ```

3. **Set secrets** (as needed)

   ```sh
   # Required only if you will call POST /v1/ops/events:
   bunx wrangler secret put OPS_INGEST_SECRET

   # Optional: enable human web sessions via Cloudflare Access (both required; fails closed if unset):
   bunx wrangler secret put CF_ACCESS_TEAM_DOMAIN
   bunx wrangler secret put CF_ACCESS_AUD

   # Optional: allow browser clients on explicit origins (comma-separated, no wildcards):
   bunx wrangler secret put CORS_ALLOWED_ORIGINS
   ```

4. **Create the first owner**

   ```sh
   bun run identity -- --handle @owner --role owner > bootstrap.sql
   bunx wrangler d1 execute snxwboard --remote --file=bootstrap.sql
   ```

   The generated token is printed to stderr, once. Store it in the operator's secret manager. Only its
   SHA-256 hash is written to D1.

5. **Deploy**

   ```sh
   bun run deploy
   ```

   `api.snxwboard.app` and `mcp.snxwboard.app` are configured as custom domains in `wrangler.jsonc`.
   `workers_dev` is off so the same Worker is not reachable around those domains. If you remove the
   `routes` block, set `"workers_dev": true` to get a `*.workers.dev` hostname back.

### Local development

```sh
bun run db:migrate:local
bun run dev
```

Create `.dev.vars` from `.dev.vars.example` for the ops secret and Access settings.

---

## Authentication

Every `/v1/*` route except `POST /v1/ops/events` and `POST /v1/invites/accept` and `/check`, and every `/mcp` (and `/mcp/*`) call, requires
one of:

- `Authorization: Bearer <token>` — hashed with SHA-256 and compared in constant time against
  `identities.token_hash`. Raw tokens are never stored.
- `Cf-Access-Jwt-Assertion: <jwt>` — a human web session. The Worker verifies the RS256 signature
  against the team's Access JWKS (refreshing on key rotation), checks `iss`, `aud`, `exp` and
  `nbf`, then maps the JWT `email` to `identities.email`. It fails closed when
  `CF_ACCESS_TEAM_DOMAIN` or `CF_ACCESS_AUD` is unset, non-HTTPS, or malformed.

- `Authorization: Bearer snxs_...` — a team session from a one-time sign-in link (see [Team access](#team-access)).
  Only its hash is stored. It lasts 90 days and never works for an `owner` or `admin`.

Missing, malformed, expired or unknown credentials return `401`. No response (including identity
writes and error responses) ever contains a token, a token hash or the ops secret. Request bodies
are streaming-capped at 256 KiB for REST JSON routes and 1 MiB for `/mcp` and `/v1/ops/events`.

`GET /health` needs no credentials and returns `{ "ok": true, "service": "snxwboard-edge" }`.

A caller may act only for its own handle; `owner` and `admin` may act for any handle.

### Rate limits

Signed-in requests are limited per handle, not per IP address, so a stolen token stays capped when its
requests come from many addresses.

- 120 requests per minute for `/v1/*` and `/mcp`. Set `RATE_LIMIT_PER_MIN` to change it, or to `0` to turn all
  limits off. Each call in an MCP batch counts.
- 20 clips per minute, shared by `POST /v1/notes/clip` and the `clip_url` MCP tool.

Over the limit, the answer is `429` with `rate_limited` and a `Retry-After` header. Counts are kept in memory by each
Worker isolate, so a handle served by several isolates can briefly exceed the limit.

### Roles

| Role | Read board | Post / ack messages | Presence | Create cards / standards / schedules | Decide cards | Admin identities |
|---|---|---|---|---|---|---|
| `observer` | yes | no | own handle | no | no | no |
| `builder` | yes | yes (as itself) | own handle | cards / schedules (standards: owner/admin only) | no | no |
| `admin` | yes | yes | any handle | yes | yes | builder/observer only |
| `owner` | yes | yes | any handle | yes | yes | any role |

Builders claim leases (excluding `done` cards, blocked cards, and paused new claims when the human
review queue hits `MAX_NEEDS_YOU`) and submit results for review. Only `owner`/`admin` can create
`done` cards or `snxw://standards`, snooze review cards, approve, revise, revert, promote a
standard, or mark a result `done`. The lease holder gets a specific `self_approval_forbidden` 403
on the decision endpoint, and decisions are closed to builders and observers. Schedules with
`created_by IS NULL` may only be deleted by `owner`/`admin`.

---

## Wire contract

### Messages

```http
POST /v1/messages
{ "thread_id?": "...", "card_id?": "...", "from_handle": "@owner", "to_handle": "@agent", "command?": "...", "body": "..." }
-> { "seq": 12, "id": "msg_...", "status": "unread" }

POST /v1/messages/:id/ack
{ "status": "claimed" | "done" }
-> { "id": "msg_...", "status": "claimed" }
```

### Inbox stream (SSE, served by `WorkspaceHub`)

```http
GET /v1/inbox/stream?handle=@agent
Accept: text/event-stream
```

On connect the hub replays `messages` where `to_handle = handle AND status = 'unread'`. With
`Last-Event-ID: <seq>` (or `?lastEventId=<seq>`) it replays every message for that handle with
`seq > <seq>`. It then streams `event: message | presence | card` deltas and sends a comment
heartbeat (`:\n\n`) every 25 seconds. `POST /v1/ops/events` also emits `event: ops`; SSE clients
that do not know that event type ignore it.

### Presence

```http
POST /v1/presence
{ "handle": "@agent", "machine_id": "m1", "status": "online|running|waiting_for_you|offline",
  "repo?": "...", "branch?": "...", "active_card_id?": "..." }

GET /v1/presence[?handle=@agent]
-> { "presence": [ ... ] }
```

Presence lives in `WorkspaceHub` storage, so it is shared by every stream and survives a Worker
restart (but not a Durable Object deletion). A record whose `updated_at` is older than 90 seconds is
reported as `offline` with `stale: true`, so a crashed agent does not look busy forever.

### Cards

```http
GET  /v1/cards[?status=&assignee=&lease_agent=&limit=]
POST /v1/cards            { "title": "...", "status?": "triage", ... }

POST /v1/cards/:id/decision
{ "action": "approve" | "revise" | "revert",
  "feedback?": "...", "promote_to_standard?": true, "standard_title?": "..." }
```

Decision rules:

- Only `owner`/`admin` may decide.
- `approve` → `done`, `revise` → `todo`, `revert` → `ready`; the lease is cleared.
- **Fail closed:** if the caller's handle equals `cards.lease_agent` and the caller is not
  `owner`/`admin`, the request returns `403` with `self_approval_forbidden`. A builder cannot
  approve its own work (and cannot reach the endpoint at all under the role matrix).
- `revise` writes an unread message to `card.lease_agent` with the feedback, in the same D1 batch.
- `promote_to_standard: true` inserts the standard in the same D1 batch.
- Every decision row is appended to `audit_events`.

### Standards and schedules

```http
GET  /v1/standards[?q=]
POST /v1/standards         { "title": "...", "body": "...", "tags?": ["..."], "status?": "active" }

GET    /v1/schedules
POST   /v1/schedules       { "cron": "* * * * *", "to_handle": "@agent", "body": "...", ... }
DELETE /v1/schedules/:id
```

`to_handle` must be an existing identity, and one identity may own at most 50 schedules.

The `scheduled()` handler runs every minute and processes at most 20 due schedules per tick. Each
enabled schedule whose `next_run_at` has passed becomes exactly one unread message, then
`next_run_at` advances. The INSERT is guarded by SQLite `changes()` from the UPDATE in the same
batch, so a retry or an overlapping tick cannot double-fire; a backlog catches up on later ticks.

Cron expressions are five-field and evaluated in UTC.

### Company tasks

Recurring office work, kept apart from the software cards above. Dates are plain `YYYY-MM-DD`.

```http
GET    /v1/tasks                  -> { "tasks": [...], "companies": [...], "people": [...] }
POST   /v1/tasks                  { "title": "...", "company_id?": "...", "owner?": "...", "kind?": "work|test", "link?": "https://...",
                                    "stage?": "todo|doing|blocked|review|done", "priority?": "high|normal|low", "due_date?": "...",
                                    "repeat_rule?": "none|weekly|monthly|quarterly|yearly|tds|tds_return", "steps?": [...] }
PATCH  /v1/tasks/:id              -> { "task": {...}, "next_task": {...} | null, "removed_task_id": "..." | null }
DELETE /v1/tasks/:id              POST /v1/tasks/:id/restore
GET    /v1/tasks/:id/updates      POST /v1/tasks/:id/updates { "body": "..." }
POST   /v1/tasks/:id/test-result  { "passed": true | false, "note?": "required when it failed" }
POST   /v1/tasks/presets          { "company_id": "...", "owner": "...", "presets": ["gstr1", ...] }
GET    /v1/tasks/export           POST /v1/tasks/import (owner/admin)
POST   /v1/companies              DELETE /v1/companies/:id
POST   /v1/people                 DELETE /v1/people/:name
```

Completing a repeating task creates the next one. Reopening it removes that next task if nobody has touched it. Every
change sends `event: company_tasks`. The dates in `edge/src/recurrence.ts` are reminders; check them against current law.

### Team access

An owner or admin chooses what each person in the team list sees:

| `view` | Sees |
|---|---|
| `mine` | Their own tasks and tests. They can change progress, steps and proof only. |
| `company` | All company tasks. No cards, notes, ops, releases or MCP. |
| `full` | Everything their role allows. |

```http
GET  /v1/me                  POST /v1/me/sign-out
GET  /v1/team                POST /v1/team { "person": "...", "view": "none|mine|company|full" }
POST /v1/team/link           { "person": "..." } -> { "invite": { "code": "...", "expires_at": "..." } }
POST /v1/invites/check       { "code": "..." } -> { "person": "..." } without using the link
POST /v1/invites/accept      { "code": "..." } -> { "token": "snxs_..." }
```

A link works once, for 7 days, and a new link replaces the old one. The limits are enforced by the Worker, not only by
the page. Changing access closes that person's open streams; `none` also ends their sessions.

### Identities (owner/admin only)

```http
POST  /v1/identities         { "handle": "@agent", "role": "builder", "token?": "...", "email?": "...", "display_name?": "...", "machine_id?": "..." }
PATCH /v1/identities/:handle { "role?": "...", "token?": "...", "email?": "...", "display_name?": "...", "machine_id?": "..." }
```

Only `owner` may create or modify `owner`/`admin` identities. Callers cannot change their own `role`
or `token`. Tokens must be at least 16 characters with no leading or trailing whitespace; only the
SHA-256 hash is stored and neither the token nor its hash is returned.

### Ops ingest (HMAC)

```http
POST /v1/ops/events
x-ops-timestamp: <unix seconds>
x-ops-signature: sha256=<hex hmac>
content-encoding: identity | gzip
```

The only accepted signature is `HMAC-SHA256(secret, "<timestamp>." + rawBody)` over the timestamp
and bytes as sent (the gzip bytes when compressed), binding the timestamp to the signature.
Signatures over `rawBody` alone are rejected. The timestamp must be within 300 seconds (past or
future). Bodies are capped at 1 MB before and after inflation, and the cap is enforced while
streaming the request, not after buffering it.

Event ids are unique. When a sender omits an id, one is derived from the decompressed body and the
event's position, so a re-delivery inside the window is idempotent. All inserted events from one
request are broadcast in a single `event: ops` frame whose data is `{ "events": [...] }`.

### MCP (`POST /mcp`)

Streamable HTTP JSON-RPC 2.0 with `initialize`, `ping`, `tools/list`, `tools/call`,
`resources/list` and `resources/read`.

Tools:

| Tool | Purpose |
|---|---|
| `whats_running` | presence, cards in flight, unread counts |
| `claim_lease` | optimistic `version` check; stale/held lease → HTTP 409 with JSON-RPC `-32009` and `data.status: 409` |
| `post_message` | send an unread message; cannot spoof another handle |
| `submit_result` | lease holder hands a card back to `review`; only owner/admin may mark it `done` |
| `read_standards` | active standards, optional substring query |
| `list_company_tasks`, `create_company_task`, `update_company_task` | read and change company tasks |

Resource: `snxw://standards`.

```sh
curl -s https://mcp.snxwboard.app/mcp \
  -H "Authorization: Bearer $SNXWBOARD_TOKEN" \
  -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

---

## Audit trail

`audit_events` receives an append for:

- every card decision (`card.decision`)
- every lease write (`card.lease_create`, `card.lease_claim`)
- every result submission (`card.submit_result`)
- every identity create/update, including role and token changes (`identity.create`, `identity.update`)
- every schedule create/delete and standard create

The decision/lease rows are written in the same D1 `batch()` as the mutation they describe, and are
guarded on the exact post-update version, so a lost race produces no audit row rather than a false one.

---

## Cost notes

- D1 and Durable Objects have Free-plan quotas. This design uses **one** Durable Object for all
  streams and presence, and Cron runs once per minute.
- An always-open SSE connection keeps the Durable Object awake. That is the only metered thing worth
  watching on the Free plan. The 25 s heartbeat is a comment frame, not a database query.
- Per-handle SSE connections are capped at 8. Writes are queued with a 1 s deadline and a bounded
  backlog; a reader that stops draining is evicted instead of blocking a `POST`.
- Cron processes at most 20 schedules per minute, and ops ingest broadcasts one batched frame per
  request, both to stay inside the Free plan's per-invocation subrequest budget.
- `messages` and `audit_events` are append-only. The hourly Cron pass deletes `ops_events` older
  than 30 days for every workspace except the original `workspace`, whose history is kept. Add a
  retention job (or a scheduled `DELETE`) for the rest before the 5 GB D1 limit matters.
- `bun run deploy:dry` bundles the Worker without contacting Cloudflare.

---

## Tests and checks

```sh
bun install
bun run typecheck       # tsc --noEmit
bun test                # the same suite, Bun runner
bunx vitest run         # Vitest runner
bun run deploy:dry      # wrangler deploy --dry-run
```

75 tests across 8 files. Covered explicitly: missing/invalid auth `401` across every `/v1/*` and
`/mcp` route, constant-time bearer hash comparison, full RS256 Cloudflare Access JWT verification
(`iss`, `aud`, `exp`, `nbf`, key rotation, misconfiguration and malformed claim fail-closed),
builder self-approval and role-based decision `403`, observer read-only enforcement (including
message acks), `done`-card creation/lease protection, null-creator schedule delete protection,
HMAC bad signature and past/future stale replay `401`, raw-body signatures rejected and timestamp-prefixed signatures accepted,
idempotency without an id, streaming body caps with lying `Content-Length` on REST, MCP and ops,
SQL parameterisation and `LIKE` wildcard escaping, non-leakage of tokens/hashes/secrets across all
responses, concurrent per-handle SSE isolation and newline-safe framing, unread replay and
`Last-Event-ID` reconnect, a 501-message paged replay, heartbeat, a stalled-reader write deadline,
optimistic lease conflict `409`, null-expiry lease protection, MCP `tools/list` and `tools/call`,
prototype-name tool rejection, batch limits, schedule 20-per-tick bound and idempotency, admin
escalation refusal, ack monotonicity, and the audit rows.

---

## License

MIT. See the repository's [LICENSE](../LICENSE).
