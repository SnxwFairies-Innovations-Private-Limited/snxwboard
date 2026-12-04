const bytes = new Uint8Array(32);
crypto.getRandomValues(bytes);
const token = `snxw_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");

console.log(`token: ${token}`);
console.log(`sha256: ${hash}`);
