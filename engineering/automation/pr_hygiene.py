#!/usr/bin/env python3
# generated-by: snxwfairies-constitution-steward — installed by snxwfairies-ops/engineering/automation/policy-sync.
"""pr_hygiene — deterministic checks for a pull request's body, evidence and scratch files.

Runs as the `PR body and evidence hygiene` step of the policy-check workflow on pull_request events.
Every finding is one GitHub annotation (`::error`, or `::warning` in warn mode) that states the fix.
Exit codes: 0 clean (or warn mode with findings), 1 findings in enforce mode or an input error.

    PR_BODY=... PR_HEAD_SHA=... PR_BASE_SHA=... python3 engineering/automation/pr_hygiene.py
    python3 engineering/automation/pr_hygiene.py --body-file body.md --head SHA --base SHA

Rules:
  1. The body is empty, or has an unclosed ``` fence (truncated).
  2. A SHA written as the head does not prefix-match the PR head sha.
  3. A backticked repository path exists neither in the head tree nor among the files this PR deletes.
  4. The diff adds evidence/scratch files: root REPORT.md, RESULT.json, PR_BODY.md, FAILURE.log,
     BRIEF.md, TASK.json; or *.sqlite-wal, *.sqlite-shm, .pytest_cache/, __pycache__/, .coverage.
  5. The diff changes code but the body has no fenced block with a test command and its result.
  6. The diff deletes a test file without `TEST_DELETION_REASON: <reason>` in the PR body.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

ROOT_SCRATCH = frozenset({"REPORT.md", "RESULT.json", "PR_BODY.md", "FAILURE.log", "BRIEF.md", "TASK.json"})
SCRATCH_SUFFIXES = (".sqlite-wal", ".sqlite-shm")
SCRATCH_DIRS = frozenset({".pytest_cache", "__pycache__"})
SCRATCH_NAMES = frozenset({".coverage"})
CODE_SUFFIXES = frozenset({".py", ".ts", ".tsx", ".js", ".jsx", ".go", ".sql"})

HEAD_REFERENCE = re.compile(r"(?<![0-9A-Za-z])head[^0-9a-f]{0,12}([0-9a-f]{7,40})", re.IGNORECASE)
INLINE_CODE = re.compile(r"(?<!`)`([^`\n]+)`(?!`)")
EXTENSION = re.compile(r"\.[A-Za-z0-9]{1,8}$")
TEST_COMMAND = re.compile(
    r"pytest|vitest|jest|npm test|pnpm test|go test|node --test|unittest", re.IGNORECASE
)
TEST_RESULT = re.compile(r"\b(?:passed|failed|ok|pass|fail)\b|✓", re.IGNORECASE)
TEST_FILE_PATTERN = re.compile(
    r"(^|/)(?:tests?|__tests__|e2e|spec)/|\.(?:test|spec)\.[A-Za-z0-9]+$|(^|/)test_[^/]+\.py$",
    re.IGNORECASE,
)
TEST_DELETION_REASON = re.compile(r"TEST_DELETION_REASON:\s*\S+", re.IGNORECASE)
HIGH_RISK_PATH = re.compile(
    r"(^|/)(?:auth|billing|payments?|migrations?|alembic|prisma|\.claude|engineering/factory)(/|$|\b)"
    r"|(^|/)\.github/workflows/"
    r"|(^|/)(?:wrangler\.(?:toml|jsonc?)|Dockerfile(?:\.[^/]+)?|package\.json|requirements[^/]*\.txt|go\.mod)$",
    re.IGNORECASE,
)

class HygieneError(Exception):
    """The check cannot run (bad inputs, missing commits, not a git repository)."""

@dataclass
class DiffFacts:
    """What the PR changed, expressed as repository-relative paths."""

    head_files: set[str] = field(default_factory=set)
    deleted_files: set[str] = field(default_factory=set)
    added_files: set[str] = field(default_factory=set)
    changed_files: set[str] = field(default_factory=set)

def fenced_blocks(body: str) -> list[str]:
    """The contents of every closed ``` block, in order; an unclosed final block is ignored."""
    blocks: list[str] = []
    current: list[str] | None = None
    for line in body.splitlines():
        if line.strip().startswith("```"):
            if current is None:
                current = []
            else:
                blocks.append("\n".join(current))
                current = None
        elif current is not None:
            current.append(line)
    return blocks

def body_problems(body: str) -> list[str]:
    """Rule 1: empty body, or a body that ends inside a code block."""
    problems: list[str] = []
    if not body.strip():
        problems.append(
            "PR body is empty — write what changed, every behaviour change, the exact test command and "
            "its output, and what is not verified"
        )
    open_fence = False
    for line in body.splitlines():
        if line.strip().startswith("```"):
            open_fence = not open_fence
    if open_fence:
        problems.append(
            "PR body ends inside an unclosed ``` code block (odd number of fences) — close the fence and "
            "re-paste the complete body instead of a truncated tail"
        )
    return problems

def head_reference_problems(body: str, head_sha: str) -> list[str]:
    """Rule 2: every `head <sha>` in the body must be a prefix of the real PR head."""
    if not head_sha:
        return ["PR head sha is unknown — set PR_HEAD_SHA to github.event.pull_request.head.sha"]
    problems: list[str] = []
    seen: set[str] = set()
    for match in HEAD_REFERENCE.finditer(body):
        written = match.group(1).lower()
        if written in seen:
            continue
        seen.add(written)
        if not head_sha.lower().startswith(written):
            problems.append(
                f"PR body says the head is {written} but the PR head is {head_sha} — copy the current "
                f"head sha ({head_sha}) into the body, or remove the stale reference"
            )
    return problems

def is_repo_path(candidate: str) -> bool:
    """True when an inline code span is a repository-relative file path worth checking."""
    if not candidate or any(char.isspace() for char in candidate):
        return False
    if "://" in candidate or candidate.startswith(("http://", "https://", "/", "~", "$", "-", "@")):
        return False
    if ".." in candidate or "=" in candidate or "/" not in candidate:
        return False
    if any(char in candidate for char in "*?{}<>|\\#"):
        return False
    first_segment = candidate.split("/", 1)[0]
    if re.fullmatch(r"(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}", first_segment):
        return False
    return bool(EXTENSION.search(candidate))

def path_reference_problems(body: str, head_files: set[str], deleted_files: set[str]) -> list[str]:
    """Rule 3: a backticked repo path must exist at head or have been deleted by this PR."""
    problems: list[str] = []
    seen: set[str] = set()
    for match in INLINE_CODE.finditer(body):
        candidate = match.group(1).replace("\r", "")
        if not is_repo_path(candidate):
            continue
        path = candidate[2:] if candidate.startswith("./") else candidate
        if path in seen:
            continue
        seen.add(path)
        if path not in head_files and path not in deleted_files:
            problems.append(
                f"PR body references `{candidate}` but that path is neither in the PR head nor deleted by "
                f"this PR — use the real repository path or remove the reference"
            )
    return problems

def scratch_problems(added_files: set[str]) -> list[str]:
    """Rule 4: evidence and scratch files must not be added by the diff."""
    problems: list[str] = []
    for path in sorted(added_files):
        parts = path.split("/")
        name = parts[-1]
        if path in ROOT_SCRATCH:
            reason = "an evidence/scratch file at the repository root"
        elif path.endswith(SCRATCH_SUFFIXES):
            reason = "a SQLite scratch file"
        elif name in SCRATCH_NAMES:
            reason = "a coverage scratch file"
        elif any(part in SCRATCH_DIRS for part in parts[:-1]):
            reason = "a Python cache file"
        else:
            continue
        problems.append(
            f"the PR adds {path} ({reason}) — remove it from the PR with `git rm --cached {path}`, add it "
            f"to .gitignore, and keep the evidence in the PR body instead"
        )
    return problems

def evidence_problems(body: str, changed_files: set[str]) -> list[str]:
    """Rule 5: a code change needs a fenced test command and its result in the body."""
    code = sorted(path for path in changed_files if Path(path).suffix.lower() in CODE_SUFFIXES)
    if not code:
        return []
    for block in fenced_blocks(body):
        if TEST_COMMAND.search(block) and TEST_RESULT.search(block):
            return []
    shown = ", ".join(code[:3]) + (", ..." if len(code) > 3 else "")
    return [
        f"the PR changes code ({shown}) but the body has no fenced block with a test command and its "
        f"result — add a ``` block containing the exact command (pytest|vitest|jest|npm test|pnpm test|"
        f"go test|node --test|python -m unittest) and the output line that shows passed/failed"
    ]

def deleted_test_problems(body: str, deleted_files: set[str]) -> list[str]:
    """Rule 6: deleted test files require an explicit TEST_DELETION_REASON in the PR body."""
    deleted_tests = sorted(path for path in deleted_files if TEST_FILE_PATTERN.search(path))
    if not deleted_tests:
        return []
    if TEST_DELETION_REASON.search(body or ""):
        return []
    shown = ", ".join(deleted_tests[:3]) + (", ..." if len(deleted_tests) > 3 else "")
    return [
        f"deleted test file(s) without justification ({shown}) — restore the tests or include "
        "`TEST_DELETION_REASON: <reason>` in the PR body (Constitution Article 8)"
    ]


def high_risk_warnings(changed_files: set[str]) -> list[str]:
    """Non-blocking notice when a PR touches auth, billing, migrations, CI, dependencies, or factory rules."""
    touched = sorted(path for path in changed_files if HIGH_RISK_PATH.search(path))
    if not touched:
        return []
    shown = ", ".join(touched[:4]) + (", ..." if len(touched) > 4 else "")
    return [
        f"HIGH-RISK PATH TOUCHED ({shown}) — requires independent evaluator check and human review before merge (Constitution Article 17)"
    ]


def evaluate(body: str, head_sha: str, facts: DiffFacts) -> list[str]:
    """Every problem the body, the head sha and the diff evidence, in rule order."""
    return [
        *body_problems(body),
        *head_reference_problems(body, head_sha),
        *path_reference_problems(body, facts.head_files, facts.deleted_files),
        *scratch_problems(facts.added_files),
        *evidence_problems(body, facts.changed_files),
        *deleted_test_problems(body, facts.deleted_files),
    ]

def _git(repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args], cwd=str(repo), capture_output=True, text=True, check=False
    )

def _zlines(result: subprocess.CompletedProcess[str]) -> set[str]:
    return {line for line in result.stdout.split("\0") if line.strip()}

def _resolve_commit(repo: Path, sha: str) -> bool:
    commit = sha + "^{commit}"
    if _git(repo, "cat-file", "-e", commit).returncode == 0:
        return True
    _git(repo, "fetch", "--no-tags", "--quiet", "origin", sha)
    return _git(repo, "cat-file", "-e", commit).returncode == 0

def collect_facts(repo: Path, base: str, head: str) -> DiffFacts:
    """Read the head tree and the base...head diff. Raises HygieneError with an actionable message."""
    if _git(repo, "rev-parse", "--git-dir").returncode != 0:
        raise HygieneError(f"{repo} is not a git repository — run this from the checked-out PR")
    for label, sha in (("base", base), ("head", head)):
        if not sha:
            raise HygieneError(
                f"the PR {label} sha is missing — pass PR_{label.upper()}_SHA "
                f"(github.event.pull_request.{label}.sha)"
            )
        if not _resolve_commit(repo, sha):
            raise HygieneError(
                f"the PR {label} commit {sha} is not in this checkout — check out with fetch-depth: 0 "
                f"and `git fetch origin {sha}`"
            )

    head_files = _zlines(_git(repo, "ls-tree", "-r", "-z", "--name-only", head))
    deleted = _git(repo, "diff", "-z", "--name-only", "--diff-filter=D", f"{base}...{head}")
    added = _git(repo, "diff", "-z", "--name-only", "--diff-filter=A", f"{base}...{head}")
    changed = _git(repo, "diff", "-z", "--name-only", f"{base}...{head}")
    if deleted.returncode != 0 or added.returncode != 0 or changed.returncode != 0:
        detail = (deleted.stderr or added.stderr or changed.stderr).strip().splitlines()
        raise HygieneError(
            "cannot diff the PR base against the head — fetch both commits with fetch-depth: 0 "
            + (f"({detail[0]})" if detail else "")
        )
    return DiffFacts(
        head_files=head_files,
        deleted_files=_zlines(deleted),
        added_files=_zlines(added),
        changed_files=_zlines(changed),
    )

def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Deterministic PR body, evidence and scratch checks.")
    parser.add_argument("--repo", type=Path, default=Path("."), help="checked-out repository (default: .)")
    parser.add_argument("--head", default=None, help="PR head sha (default: env PR_HEAD_SHA)")
    parser.add_argument("--base", default=None, help="PR base sha (default: env PR_BASE_SHA)")
    body = parser.add_mutually_exclusive_group()
    body.add_argument("--body", default=None, help="PR body text (default: env PR_BODY)")
    body.add_argument("--body-file", type=Path, default=None, help="read the PR body from a file")
    parser.add_argument(
        "--mode",
        choices=("enforce", "warn"),
        default=None,
        help="enforce fails the check (default); warn annotates and exits 0 (default: env PR_HYGIENE_MODE)",
    )
    return parser

def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)

    mode = (args.mode or os.environ.get("PR_HYGIENE_MODE", "") or "enforce").strip().lower()
    if mode not in {"enforce", "warn"}:
        print(
            f"::error::PR_HYGIENE_MODE={mode!r} is invalid — set it to enforce (default) or warn"
        )
        return 1

    if args.body is not None:
        body = args.body
    elif args.body_file is not None:
        try:
            body = args.body_file.read_text(encoding="utf-8")
        except OSError as exc:
            print(f"::error::cannot read --body-file {args.body_file}: {exc} — pass an existing file")
            return 1
    else:
        body = os.environ.get("PR_BODY", "")

    head = args.head or os.environ.get("PR_HEAD_SHA", "")
    base = args.base or os.environ.get("PR_BASE_SHA", "")
    if not head:
        resolved = _git(args.repo, "rev-parse", "HEAD")
        head = resolved.stdout.strip() if resolved.returncode == 0 else ""

    try:
        facts = collect_facts(args.repo, base, head)
    except HygieneError as exc:
        print(f"::error::{exc}")
        return 1

    for notice in high_risk_warnings(facts.changed_files):
        print(f"::warning::{notice}")

    problems = evaluate(body, head, facts)
    if not problems:
        print(f"PR hygiene: no problems found ({len(facts.changed_files)} changed path(s) vs base).")
        return 0

    level = "warning" if mode == "warn" else "error"
    for problem in problems:
        print(f"::{level}::{problem}")
    if mode == "warn":
        print(f"PR hygiene: {len(problems)} problem(s) found — warn mode, not failing.")
        return 0
    print(f"PR hygiene: {len(problems)} problem(s) found — fix each line above.")
    return 1

if __name__ == "__main__":
    raise SystemExit(main())
