#!/usr/bin/env python3
# generated-by: snxwfairies-constitution-steward — installed by snxwfairies-ops/engineering/automation/policy-sync.
"""comment_hygiene — lexer-safe enforcement of Constitution Article 4.1 (zero narrative comments).

Flags newly added narrative/"what" comments on a PR diff or working tree while preserving
shebangs, governance markers, compiler/linter directives, SQL/DDL contract markers, docstrings,
and program-visible type or API metadata.
"""

from __future__ import annotations

import argparse
import io
import os
import re
import subprocess
import sys
import tokenize
from dataclasses import dataclass
from pathlib import Path

PY_EXTENSIONS = frozenset({".py", ".pyi"})
C_LIKE_EXTENSIONS = frozenset({".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rs"})
JS_TS_EXTENSIONS = frozenset({".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"})
SHELL_EXTENSIONS = frozenset({".sh", ".bash"})
SQL_EXTENSIONS = frozenset({".sql"})
SUPPORTED_EXTENSIONS = PY_EXTENSIONS | C_LIKE_EXTENSIONS | SHELL_EXTENSIONS | SQL_EXTENSIONS

REGEX_PREFIX_CHARS = frozenset("([ {,:;=?!~&|+-*%<>^/")
REGEX_PREFIX_WORDS = frozenset(
    {"return", "throw", "case", "default", "typeof", "void", "delete", "in", "instanceof", "new", "else", "do", "yield", "await", "of"}
)

HUNK_HEADER = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")

GOVERNANCE_MARKER = re.compile(
    r"generated-by:\s*snxwfairies-constitution-steward|end-generated-block:|policy-sync:(begin|end)"
)
ENCODING_COOKIE = re.compile(r"^[ \t]*#.*(?:coding[:=]\s*[-\w.]+|-\*-.*-\*-)")
LICENSE_MARKER = re.compile(r"\b(?:SPDX-License-Identifier|Copyright\b|Licensed under)\b", re.IGNORECASE)
DIRECTIVE_PATTERN = re.compile(
    r"(?:"
    r"\bnoqa\b"
    r"|#\s*clock:\s*independent\b"
    r"|\btype:\s*ignore\b"
    r"|\bpylint:\s*"
    r"|\bmypy:\s*"
    r"|\bpyright:\s*"
    r"|\bruff:\s*"
    r"|\bfmt:\s*(?:off|on|skip)\b"
    r"|\bpragma:\s*no\s*cover\b"
    r"|\bisort:\s*"
    r"|\bbandit:\s*"
    r"|\bnosec\b"
    r"|\bpyre-(?:ignore|fixme)\b"
    r"|\bflake8:\s*"
    r"|@ts-(?:expect-error|ignore|nocheck|check)\b"
    r"|\beslint-(?:disable|enable|env)\b"
    r"|\bprettier-ignore\b"
    r"|\bbiome-ignore\b"
    r"|\boxlint-(?:disable|enable)\b"
    r"|\b(?:istanbul|c8|v8)\s+ignore\b"
    r"|\bnode:coverage\s+(?:disable|enable)\b"
    r"|@vite-ignore\b"
    r"|\bwebpack[A-Z]\w+\s*:"
    r"|@jsx(?:ImportSource|Runtime|Frag)?\b"
    r"|///?\s*<reference\s+(?:path|types|lib)="
    r"|[#@]__PURE__\b"
    r"|sourceMappingURL="
    r"|\bgo:(?:generate|embed|build|noinline|nosplit|linkname)\b"
    r"|\+build\b"
    r"|\bnolint\b"
    r"|#cgo\b"
    r"|\bclippy::"
    r"|\brustfmt::"
    r"|\bshellcheck\s+(?:disable|source)="
    r")",
    re.IGNORECASE,
)
CONTRACT_MARKER = re.compile(
    r"(?:"
    r"\b(?:rollback|deploy-order|manual-restore|migrate)\s*:"
    r"|\+goose\s+(?:Up|Down|StatementBegin|StatementEnd)"
    r"|\bexpand-only\b"
    r"|\b(?:auto-?generated|do not edit)\b"
    r"|\bJSON\s+block\b"
    r"|\b(?:region|endregion)\b"
    r")",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class CommentSpan:
    """Single lexed comment with exact 1-based line coordinates and 0-based string offsets."""

    start_offset: int
    end_offset: int
    start_line: int
    end_line: int
    text: str


@dataclass(frozen=True)
class Finding:
    """Disallowed narrative comment discovered on a changed or scanned line."""

    path: str
    line: int
    snippet: str


def _line_offsets(text: str) -> list[int]:
    starts = [0]
    for idx, ch in enumerate(text):
        if ch == "\n":
            starts.append(idx + 1)
    return starts


def _to_offset(starts: list[int], line: int, col: int) -> int:
    return starts[line - 1] + col


def _extract_python_comments(text: str) -> list[CommentSpan]:
    starts = _line_offsets(text)
    spans: list[CommentSpan] = []
    try:
        tokens = tokenize.generate_tokens(io.StringIO(text).readline)
        for tok in tokens:
            if tok.type == tokenize.COMMENT:
                start_off = _to_offset(starts, tok.start[0], tok.start[1])
                end_off = _to_offset(starts, tok.end[0], tok.end[1])
                spans.append(
                    CommentSpan(
                        start_offset=start_off,
                        end_offset=end_off,
                        start_line=tok.start[0],
                        end_line=tok.end[0],
                        text=tok.string,
                    )
                )
    except (tokenize.TokenError, IndentationError):
        return spans
    return spans


def _advance(text: str, i: int, line: int) -> tuple[int, int]:
    if text[i] == "\n":
        return i + 1, line + 1
    return i + 1, line


def _match_rust_raw_start(text: str, i: int) -> int | None:
    if text[i] != "r":
        return None
    n = len(text)
    j = i + 1
    hashes = 0
    while j < n and text[j] == "#":
        hashes += 1
        j += 1
    if j < n and text[j] == '"':
        return hashes
    return None


def _extract_c_like_comments(text: str, ext: str) -> list[CommentSpan]:
    spans: list[CommentSpan] = []
    n = len(text)
    i = 0
    line = 1
    allow_regex = ext in JS_TS_EXTENSIONS
    prev_word = ""
    prev_ch = ""

    def skip_string(quote: str, start: int, cur_line: int) -> tuple[int, int]:
        pos = start + 1
        ln = cur_line
        while pos < n:
            ch = text[pos]
            if ch == "\\":
                pos, ln = _advance(text, pos, ln)
                if pos < n:
                    pos, ln = _advance(text, pos, ln)
                continue
            if ch == quote:
                pos, ln = _advance(text, pos, ln)
                break
            pos, ln = _advance(text, pos, ln)
        return pos, ln

    def skip_template(start: int, cur_line: int) -> tuple[int, int]:
        pos = start + 1
        ln = cur_line
        while pos < n:
            ch = text[pos]
            if ch == "\\":
                pos, ln = _advance(text, pos, ln)
                if pos < n:
                    pos, ln = _advance(text, pos, ln)
                continue
            if ch == "`":
                pos, ln = _advance(text, pos, ln)
                break
            if ext in JS_TS_EXTENSIONS and ch == "$" and pos + 1 < n and text[pos + 1] == "{":
                pos += 2
                depth = 1
                while pos < n and depth > 0:
                    inner = text[pos]
                    if inner == "\\":
                        pos, ln = _advance(text, pos, ln)
                        if pos < n:
                            pos, ln = _advance(text, pos, ln)
                        continue
                    if inner in ('"', "'"):
                        pos, ln = skip_string(inner, pos, ln)
                        continue
                    if inner == "`":
                        pos, ln = skip_template(pos, ln)
                        continue
                    if inner == "{":
                        depth += 1
                        pos, ln = _advance(text, pos, ln)
                        continue
                    if inner == "}":
                        depth -= 1
                        pos, ln = _advance(text, pos, ln)
                        continue
                    if inner == "/" and pos + 1 < n and text[pos + 1] == "/":
                        c_start, c_line = pos, ln
                        while pos < n and text[pos] != "\n":
                            pos += 1
                        spans.append(CommentSpan(c_start, pos, c_line, c_line, text[c_start:pos]))
                        continue
                    if inner == "/" and pos + 1 < n and text[pos + 1] == "*":
                        c_start, c_line = pos, ln
                        pos += 2
                        while pos < n - 1 and not (text[pos] == "*" and text[pos + 1] == "/"):
                            pos, ln = _advance(text, pos, ln)
                        if pos < n - 1:
                            pos += 2
                        else:
                            pos = n
                        spans.append(CommentSpan(c_start, pos, c_line, ln, text[c_start:pos]))
                        continue
                    pos, ln = _advance(text, pos, ln)
                continue
            pos, ln = _advance(text, pos, ln)
        return pos, ln

    while i < n:
        ch = text[i]
        if ch.isspace():
            i, line = _advance(text, i, line)
            continue

        if ext == ".rs" and ch == "r":
            hashes = _match_rust_raw_start(text, i)
            if hashes is not None and (i == 0 or not (text[i - 1].isalnum() or text[i - 1] == "_")):
                i += 1 + hashes + 1
                closing = '"' + ("#" * hashes)
                while i < n:
                    if text.startswith(closing, i):
                        i += len(closing)
                        break
                    i, line = _advance(text, i, line)
                prev_word, prev_ch = "", '"'
                continue

        if ch in ('"', "'"):
            # INVARIANT: in Rust, `'a` lifetimes start with a single quote without a closing quote.
            if ext == ".rs" and ch == "'" and i + 2 < n and text[i + 2] != "'" and text[i + 1] != "\\":
                i, line = _advance(text, i, line)
                prev_word, prev_ch = "", "'"
                continue
            i, line = skip_string(ch, i, line)
            prev_word, prev_ch = "", ch
            continue

        if ch == "`" and (ext in JS_TS_EXTENSIONS or ext == ".go"):
            i, line = skip_template(i, line)
            prev_word, prev_ch = "", "`"
            continue

        if ch == "/" and i + 1 < n:
            nxt = text[i + 1]
            if nxt == "/":
                # INVARIANT: URL schemes like `https://example.com` in JSX text have `scheme:` immediately before `//`.
                before = text[max(0, i - 16):i]
                if ext in {".tsx", ".jsx"} and re.search(r"[A-Za-z][A-Za-z0-9+.-]*:$", before):
                    i += 2
                    prev_word, prev_ch = "", "/"
                    continue
                c_start, c_line = i, line
                while i < n and text[i] != "\n":
                    i += 1
                spans.append(CommentSpan(c_start, i, c_line, c_line, text[c_start:i]))
                continue
            if nxt == "*":
                c_start, c_line = i, line
                i += 2
                while i < n - 1 and not (text[i] == "*" and text[i + 1] == "/"):
                    i, line = _advance(text, i, line)
                if i < n - 1:
                    i += 2
                else:
                    i = n
                spans.append(CommentSpan(c_start, i, c_line, line, text[c_start:i]))
                continue
            if allow_regex and (prev_ch in REGEX_PREFIX_CHARS or prev_ch == "" or prev_word in REGEX_PREFIX_WORDS):
                i += 1
                in_class = False
                while i < n and text[i] != "\n":
                    rch = text[i]
                    if rch == "\\":
                        i += 2
                        continue
                    if rch == "[":
                        in_class = True
                    elif rch == "]" and in_class:
                        in_class = False
                    elif rch == "/" and not in_class:
                        i += 1
                        break
                    i += 1
                prev_word, prev_ch = "", "/"
                continue

        if ch.isalpha() or ch == "_" or ch == "$":
            start_w = i
            while i < n and (text[i].isalnum() or text[i] in "_$"):
                i += 1
            prev_word = text[start_w:i]
            prev_ch = prev_word[-1]
            continue

        prev_word = ""
        prev_ch = ch
        i, line = _advance(text, i, line)

    return spans


def _extract_shell_comments(text: str) -> list[CommentSpan]:
    spans: list[CommentSpan] = []
    n = len(text)
    i = 0
    line = 1
    in_single = False
    in_double = False

    while i < n:
        ch = text[i]
        if in_single:
            if ch == "'":
                in_single = False
            i, line = _advance(text, i, line)
            continue
        if ch == "\\":
            i, line = _advance(text, i, line)
            if i < n:
                i, line = _advance(text, i, line)
            continue
        if in_double:
            if ch == '"':
                in_double = False
            i, line = _advance(text, i, line)
            continue
        if ch == "'":
            in_single = True
            i, line = _advance(text, i, line)
            continue
        if ch == '"':
            in_double = True
            i, line = _advance(text, i, line)
            continue
        if ch == "$" and i + 1 < n and text[i + 1] == "{":
            i += 2
            depth = 1
            while i < n and depth > 0:
                if text[i] == "\\":
                    i, line = _advance(text, i, line)
                    if i < n:
                        i, line = _advance(text, i, line)
                    continue
                if text[i] == "{":
                    depth += 1
                elif text[i] == "}":
                    depth -= 1
                i, line = _advance(text, i, line)
            continue
        if ch == "#":
            prev = text[i - 1] if i > 0 else None
            if prev is None or prev in " \t\n;&|(){}":
                c_start, c_line = i, line
                while i < n and text[i] != "\n":
                    i += 1
                spans.append(CommentSpan(c_start, i, c_line, c_line, text[c_start:i]))
                continue
        i, line = _advance(text, i, line)

    return spans


def _extract_sql_comments(text: str) -> list[CommentSpan]:
    spans: list[CommentSpan] = []
    n = len(text)
    i = 0
    line = 1

    while i < n:
        ch = text[i]
        if ch in ("'", '"'):
            quote = ch
            i, line = _advance(text, i, line)
            while i < n:
                if text[i] == quote:
                    if i + 1 < n and text[i + 1] == quote:
                        i += 2
                        continue
                    i, line = _advance(text, i, line)
                    break
                i, line = _advance(text, i, line)
            continue
        if ch == "$":
            tag_match = re.match(r"\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$", text[i:])
            if tag_match:
                tag = tag_match.group(0)
                end_idx = text.find(tag, i + len(tag))
                if end_idx != -1:
                    limit = end_idx + len(tag)
                    while i < limit:
                        i, line = _advance(text, i, line)
                    continue
        if ch == "-" and i + 1 < n and text[i + 1] == "-":
            c_start, c_line = i, line
            while i < n and text[i] != "\n":
                i += 1
            spans.append(CommentSpan(c_start, i, c_line, c_line, text[c_start:i]))
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            c_start, c_line = i, line
            i += 2
            while i < n - 1 and not (text[i] == "*" and text[i + 1] == "/"):
                i, line = _advance(text, i, line)
            if i < n - 1:
                i += 2
            else:
                i = n
            spans.append(CommentSpan(c_start, i, c_line, line, text[c_start:i]))
            continue
        i, line = _advance(text, i, line)

    return spans


def extract_comments(text: str, ext: str) -> list[CommentSpan]:
    """Return every comment token in `text` for the given lowercase file extension."""
    ext = ext.lower()
    if ext in PY_EXTENSIONS:
        return _extract_python_comments(text)
    if ext in C_LIKE_EXTENSIONS:
        return _extract_c_like_comments(text, ext)
    if ext in SHELL_EXTENSIONS:
        return _extract_shell_comments(text)
    if ext in SQL_EXTENSIONS:
        return _extract_sql_comments(text)
    return []


def _strip_comment_leader(comment_text: str) -> list[str]:
    stripped = comment_text.strip()
    if stripped.startswith("/*") and stripped.endswith("*/"):
        inner = stripped[2:-2]
        lines = []
        for raw in inner.splitlines():
            clean = raw.strip().lstrip("*").strip()
            if clean:
                lines.append(clean)
        return lines
    for leader in ("///", "//", "--", "#"):
        if stripped.startswith(leader):
            return [stripped[len(leader):].strip()]
    return [stripped]


def is_allowed_comment(comment_text: str, start_line: int, ext: str) -> bool:
    """Return True if a comment is a preserved directive, marker, docstring, or type metadata."""
    stripped = comment_text.strip()
    if not stripped:
        return True
    if start_line == 1 and stripped.startswith("#!"):
        return True
    if start_line <= 2 and ext in (PY_EXTENSIONS | SHELL_EXTENSIONS) and ENCODING_COOKIE.match(stripped):
        return True
    if GOVERNANCE_MARKER.search(stripped):
        return True
    if LICENSE_MARKER.search(stripped):
        return True
    if DIRECTIVE_PATTERN.search(stripped):
        return True
    if CONTRACT_MARKER.search(stripped):
        return True
    if stripped.startswith("/**") and re.search(r"@[A-Za-z][\w.-]*\b", stripped):
        return True
    if ext == ".rs" and stripped.startswith(("///", "//!", "/**", "/*!")):
        return True
    lines = _strip_comment_leader(stripped)
    if not lines:
        return True
    if ext in SQL_EXTENSIONS and any(re.match(r"^(?:up|down)$", ln, re.IGNORECASE) for ln in lines):
        return True
    return False


def parse_added_lines(diff_text: str) -> dict[str, set[int]]:
    """Map repository-relative path -> set of 1-based added line numbers from `git diff -U0`."""
    added: dict[str, set[int]] = {}
    current_path: str | None = None
    for line in diff_text.splitlines():
        if line.startswith("+++ b/"):
            current_path = line[6:]
            added.setdefault(current_path, set())
            continue
        if line.startswith("+++ /dev/null"):
            current_path = None
            continue
        if current_path is None:
            continue
        match = HUNK_HEADER.match(line)
        if match:
            start = int(match.group(1))
            count = 1 if match.group(2) is None else int(match.group(2))
            if count > 0:
                added[current_path].update(range(start, start + count))
    return added


def scan_added_comments(repo: Path, base: str | None, head: str | None, working_tree: bool = False,
                        paths: list[str] | None = None) -> list[Finding]:
    """Scan added lines in `base...head` (or working tree vs HEAD) and return disallowed comments."""
    cmd = ["git", "diff", "-U0"]
    if working_tree:
        cmd.append("HEAD")
    else:
        cmd.append(f"{base}...{head}")
    if paths:
        cmd.append("--")
        cmd.extend(paths)
    diff = subprocess.run(cmd, cwd=str(repo), capture_output=True, text=True, check=False)
    if diff.returncode != 0 and working_tree:
        # WHY: brand-new repositories with no commits lack HEAD, so diff against the empty tree fails.
        diff = subprocess.run(["git", "diff", "-U0", "--cached", *(("--", *paths) if paths else ())],
                              cwd=str(repo), capture_output=True, text=True, check=False)
    if diff.returncode != 0:
        raise RuntimeError(diff.stderr.strip() or "git diff failed")

    added_by_file = parse_added_lines(diff.stdout)
    findings: list[Finding] = []
    for rel_path, lines in sorted(added_by_file.items()):
        if not lines:
            continue
        ext = Path(rel_path).suffix.lower()
        if ext not in SUPPORTED_EXTENSIONS:
            continue
        if working_tree:
            target = repo / rel_path
            if not target.is_file():
                continue
            source = target.read_text(encoding="utf-8", errors="ignore")
        else:
            blob = subprocess.run(
                ["git", "show", f"{head}:{rel_path}"],
                cwd=str(repo),
                capture_output=True,
                text=True,
                check=False,
            )
            if blob.returncode != 0:
                continue
            source = blob.stdout
        for span in extract_comments(source, ext):
            if span.start_line in lines and not is_allowed_comment(span.text, span.start_line, ext):
                first_line = span.text.splitlines()[0].strip()
                if len(first_line) > 80:
                    first_line = first_line[:77] + "..."
                findings.append(Finding(path=rel_path, line=span.start_line, snippet=first_line))
    return findings


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Enforce Constitution Article 4.1 on added lines.")
    parser.add_argument("--repo", type=Path, default=Path("."), help="git repository root")
    parser.add_argument("--head", default=None, help="head commit SHA (default: PR_HEAD_SHA or HEAD)")
    parser.add_argument("--base", default=None, help="base commit SHA (default: PR_BASE_SHA)")
    parser.add_argument("--working-tree", action="store_true", help="scan uncommitted working tree diff against HEAD")
    parser.add_argument("--files", nargs="*", default=None, help="limit scan to specific repository-relative paths")
    parser.add_argument("--mode", choices=("enforce", "warn"), default=None)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    mode = (args.mode or os.environ.get("COMMENT_HYGIENE_MODE", "") or "enforce").strip().lower()
    if mode not in {"enforce", "warn"}:
        print(f"::error::COMMENT_HYGIENE_MODE={mode!r} is invalid — set enforce or warn")
        return 1

    head = args.head or os.environ.get("PR_HEAD_SHA", "")
    base = args.base or os.environ.get("PR_BASE_SHA", "")
    if not args.working_tree:
        if not head:
            res = subprocess.run(["git", "rev-parse", "HEAD"], cwd=str(args.repo), capture_output=True, text=True, check=False)
            head = res.stdout.strip() if res.returncode == 0 else ""
        if not base or not head:
            print("::error::PR_BASE_SHA and PR_HEAD_SHA are required (or pass --working-tree)")
            return 1

    try:
        findings = scan_added_comments(args.repo, base or None, head or None, args.working_tree, args.files)
    except RuntimeError as exc:
        print(f"::error::{exc}")
        return 1

    if not findings:
        print("Comment hygiene: no narrative comments added.")
        return 0

    level = "warning" if mode == "warn" else "error"
    for item in findings:
        print(
            f"::{level} file={item.path},line={item.line}::narrative comment added ({item.snippet}) — "
            "remove explanatory prose and express invariants in executable checks"
        )
    if mode == "warn":
        print(f"Comment hygiene: {len(findings)} finding(s) — warn mode, not failing.")
        return 0
    print(f"Comment hygiene: {len(findings)} narrative comment(s) added — clean up before merge.")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
