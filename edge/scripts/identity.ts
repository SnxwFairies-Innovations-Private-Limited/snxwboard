/**
 * Emits SQL to create an identity (and its audit row) without touching a live
 * database from this process.
 *
 *   bun run identity -- --handle @owner --role owner
 *   bun run identity -- --handle @agent --role builder --email agent@example.com --token "$TOKEN"
 *
 * SQL goes to stdout; the generated token, if any, goes to stderr so it is not
 * captured by `> bootstrap.sql`.
 *
 * Apply it with:
 *   npx wrangler d1 execute snxwboard --remote --file=bootstrap.sql
 */

import { randomUUID } from "node:crypto";

interface Args {
  handle?: string;
  role?: string;
  email?: string;
  "display-name"?: string;
  "machine-id"?: string;
  token?: string;
}

const argv = process.argv.slice(2);
const args: Args = {};
for (let i = 0; i < argv.length; i += 1) {
  const key = argv[i];
  if (!key.startsWith("--")) continue;
  const name = key.slice(2) as keyof Args;
  const value = argv[i + 1];
  if (!value || value.startsWith("--")) {
    console.error(`Missing value for --${name}`);
    process.exit(1);
  }
  args[name] = value;
  i += 1;
}

const handleRaw = args.handle?.trim();
const role = args.role?.trim();
const roles = ["owner", "admin", "builder", "observer"];

if (!handleRaw || !role || !roles.includes(role)) {
  console.error("Usage: bun run identity -- --handle @owner --role owner|admin|builder|observer");
  process.exit(1);
}

const handle = handleRaw.startsWith("@") ? handleRaw : `@${handleRaw}`;
if (!/^@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(handle)) {
  console.error("handle must match @name (letters, digits, dot, underscore or dash)");
  process.exit(1);
}

const suppliedToken = args.token;
const token =
  suppliedToken ??
  `snxw_${[...crypto.getRandomValues(new Uint8Array(32))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")}`;
if (token.length < 16) {
  console.error("token must be at least 16 characters");
  process.exit(1);
}

const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
const now = new Date().toISOString();

const quote = (value: string | null | undefined) =>
  value === null || value === undefined ? "NULL" : `'${value.replace(/'/g, "''")}'`;

const id = `idn_${randomUUID().replace(/-/g, "")}`;
const auditId = `aud_${randomUUID().replace(/-/g, "")}`;
const detail = JSON.stringify({ role, token_set: true, bootstrap: true }).replace(/'/g, "''");

console.log(
  `INSERT INTO identities (id, handle, email, display_name, role, token_hash, machine_id, created_at, updated_at)\n` +
    `VALUES (${quote(id)}, ${quote(handle)}, ${quote(args.email?.toLowerCase())}, ${quote(
      args["display-name"],
    )}, ${quote(role)}, ${quote(hash)}, ${quote(args["machine-id"])}, ${quote(now)}, ${quote(now)});\n` +
    `INSERT INTO audit_events (id, actor, action, subject, detail, created_at)\n` +
    `VALUES (${quote(auditId)}, 'bootstrap', 'identity.create', ${quote(handle)}, '${detail}', ${quote(
      now,
    )});`,
);

if (suppliedToken) {
  console.error("Used the supplied --token. The hash above is what D1 stores.");
} else {
  console.error("Generated token (shown once, not stored by this script):");
  console.error(token);
}
