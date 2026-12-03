/**
 * Generates a bearer token and its SHA-256 hash.
 *
 *   bun run token
 *
 * Store the token in the agent's secret store. Put the hash in D1
 * (identities.token_hash) or let scripts/identity.ts emit the SQL for you.
 */
const bytes = new Uint8Array(32);
crypto.getRandomValues(bytes);
const token = `snxw_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");

console.log(`token: ${token}`);
console.log(`sha256: ${hash}`);
