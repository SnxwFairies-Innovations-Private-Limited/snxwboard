#!/usr/bin/env sh
set -eu

REPO="SnxwFairies-Innovations-Private-Limited/snxwboard"

fail() {
  printf 'snxw install: %s\n' "$1" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is required"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    fail "sha256sum or shasum is required"
  fi
}

asset_url() {
  tr ',' '\n' <"$1" |
    sed -n 's/.*"browser_download_url"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' |
    grep -E "$2" | head -n 1 || true
}

main() {
  need curl
  need tar
  need awk
  need mktemp

  case "$(uname -s)" in
    Linux) OS=linux ;;
    Darwin) OS=darwin ;;
    *) fail "unsupported system $(uname -s); download a release from https://github.com/${REPO}/releases" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) ARCH=amd64 ;;
    aarch64 | arm64) ARCH=arm64 ;;
    *) fail "unsupported processor $(uname -m)" ;;
  esac

  BIN_DIR="${SNXW_INSTALL_DIR:-$HOME/.local/bin}"
  if [ -n "${SNXW_VERSION:-}" ]; then
    RELEASE="tags/${SNXW_VERSION}"
  else
    RELEASE="latest"
  fi

  TMPDIR="$(mktemp -d)"
  trap 'rm -rf "$TMPDIR"' EXIT
  trap 'exit 1' HUP INT TERM

  curl -fsSL --proto '=https' "https://api.github.com/repos/${REPO}/releases/${RELEASE}" -o "$TMPDIR/release.json" ||
    fail "could not read release ${SNXW_VERSION:-latest}"

  ARCHIVE_URL="$(asset_url "$TMPDIR/release.json" "_${OS}_${ARCH}\.tar\.gz$")"
  SUMS_URL="$(asset_url "$TMPDIR/release.json" '/checksums\.txt$')"
  [ -n "$ARCHIVE_URL" ] || fail "this release has no build for ${OS}/${ARCH}"
  [ -n "$SUMS_URL" ] || fail "this release has no checksums.txt"
  ARCHIVE="${ARCHIVE_URL##*/}"

  curl -fsSL --proto '=https' "$ARCHIVE_URL" -o "$TMPDIR/$ARCHIVE" || fail "could not download $ARCHIVE"
  curl -fsSL --proto '=https' "$SUMS_URL" -o "$TMPDIR/checksums.txt" || fail "could not download checksums.txt"

  EXPECTED="$(awk -v name="$ARCHIVE" '$2 == name || $2 == "*" name {print $1; exit}' "$TMPDIR/checksums.txt")"
  ACTUAL="$(sha256_of "$TMPDIR/$ARCHIVE")"
  [ -n "$EXPECTED" ] || fail "checksums.txt does not list $ARCHIVE"
  [ "$EXPECTED" = "$ACTUAL" ] || fail "checksum mismatch for $ARCHIVE; nothing was installed"

  tar -xzf "$TMPDIR/$ARCHIVE" -C "$TMPDIR" snxw || fail "could not unpack $ARCHIVE"
  mkdir -p "$BIN_DIR"
  chmod +x "$TMPDIR/snxw"
  mv -f "$TMPDIR/snxw" "$BIN_DIR/snxw"

  printf 'Installed snxw to %s\n' "$BIN_DIR/snxw"
  SNXW_CMD="snxw"
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *)
      SNXW_CMD="\"$BIN_DIR/snxw\""
      printf 'Add %s to your PATH to run it by name.\n' "$BIN_DIR"
      ;;
  esac
  printf '\nNext (15 seconds, zero env vars):\n'
  printf '  %s login     # connects this machine to snxwboard.app and auto-detects Claude/Codex/Cursor/OpenCode\n' "$SNXW_CMD"
  printf '  %s up        # starts syncing live sessions & approvals\n' "$SNXW_CMD"
  printf '\nOr run locally without cloud sync: %s up (leave running), then %s open in another terminal\n' "$SNXW_CMD" "$SNXW_CMD"
}

main "$@"
