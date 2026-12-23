#!/usr/bin/env bash
set -euo pipefail

: "${WEB_URL:?}" "${API_URL:?}" "${ACCESS_ID:?}" "${ACCESS_SECRET:?}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
umask 077
printf 'header = "CF-Access-Client-Id: %s"\nheader = "CF-Access-Client-Secret: %s"\n' \
  "$ACCESS_ID" "$ACCESS_SECRET" > "$work/access"

fail() {
  echo "::error::$1"
  return 1
}

blocked() {
  local code
  code=$(curl -sS --max-time 10 -D "$work/headers" -o /dev/null -w '%{http_code}' "$1") || return 1
  if grep -qi '^cf-mitigated: challenge' "$work/headers"; then
    fail "Cloudflare challenged this client on $1"
    return 1
  fi
  case "$code" in
    302 | 403) echo "blocked without sign-in ($code): $1" ;;
    *) fail "$1 returned $code without sign-in" ;;
  esac
}

signed_in() {
  curl -fsS --max-time 10 --config "$work/access" -D "$work/headers" -o "$work/body" "$1" || {
    fail "$1 failed: $(grep -iE '^(HTTP|cf-mitigated)' "$work/headers" | tr -d '\r' | paste -sd ' ')"
    return 1
  }
  grep -qi '^x-robots-tag: noindex, nofollow, noarchive' "$work/headers" || fail "$1 has no X-Robots-Tag" || return 1
  grep -qi '^x-snxwbox-env: staging' "$work/headers" || fail "$1 has no X-Snxwbox-Env" || return 1
}

check() {
  blocked "$WEB_URL/" || return 1
  blocked "$API_URL/v1/projects" || return 1
  signed_in "$API_URL/health" || return 1
  jq -e '.ok == true' "$work/body" >/dev/null || fail "API is not healthy" || return 1
  signed_in "$WEB_URL/" || return 1
  grep -qF '<title>[STAGING] ' "$work/body" || fail "title is not marked" || return 1
  grep -qF '<meta name="robots" content="noindex, nofollow, noarchive"' "$work/body" || fail "robots meta tag is missing" || return 1
  signed_in "$WEB_URL/v1/projects" || return 1
  jq -e '.projects | length > 0' "$work/body" >/dev/null || fail "staging has no projects" || return 1
  for url in "$WEB_URL" "$API_URL"; do
    signed_in "$url/robots.txt" || return 1
    grep -qxF 'Disallow: /' "$work/body" || fail "$url/robots.txt allows crawlers" || return 1
  done
}

for _ in $(seq 1 18); do
  if check; then
    echo "staging is live"
    exit 0
  fi
  sleep 10
done
exit 1
