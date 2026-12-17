# generated-by: snxwfairies-constitution-steward
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

OPS = "Snxwfairies-OPS/snxwfairies-ops"
ROOT = Path(__file__).resolve().parents[1]


def run(*args):
    return subprocess.run(args, cwd=ROOT, check=True, capture_output=True, text=True, timeout=12).stdout


def load(revision, paths):
    fields = " ".join(
        f'doc{i}:object(expression:"{revision}:{path}"){{... on Blob{{text}}}}'
        for i, path in enumerate(paths)
    )
    owner, name = OPS.split("/")
    query = f'query{{repository(owner:"{owner}",name:"{name}"){{{fields}}}}}'
    data = json.loads(run("gh", "api", "--hostname", "github.com", "graphql", "-f", "query=" + query))
    repo = data["data"]["repository"]
    return [((repo.get(f"doc{i}") or {}).get("text") or "").strip() for i in range(len(paths))]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--hook", action="store_true")
    parser.add_argument("--revision")
    parser.add_argument("paths", nargs="*")
    args = parser.parse_args()
    missing = []
    try:
        revision = args.revision or run(
            "gh", "api", "--hostname", "github.com", f"repos/{OPS}/commits/main", "--jq", ".sha"
        ).strip()
        if not re.fullmatch("[a-f0-9]{40}", revision):
            raise ValueError
        paths = args.paths
        if not paths:
            url = run("git", "remote", "get-url", "origin").strip()
            product = url.rstrip("/").split("/")[-1].lower().removesuffix(".git")
            paths = ["engineering/README.md", f"engineering/context/{product}/README.md", "skills/README.md"]
        if len(paths) > 12 or not all(len(p) <= 512 and re.fullmatch(r"(engineering|skills|[.]claude/skills)/[\w./-]+[.]md", p)
                   and ".." not in p for p in paths):
            raise ValueError
        docs = load(revision, paths)
        missing = [p for p, doc in zip(paths, docs) if not doc]
        if missing:
            raise ValueError
        message = f"{OPS}@{revision}\nRead more with python3 -I .snxw/ops.py --revision {revision} PATH\n"
        message += "\n\n".join(f"--- {p} ---\n{doc}" for p, doc in zip(paths, docs))
        status = 0
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, AttributeError, ValueError):
        message = (f"BLOCKED: cannot load {OPS} policy and context. Check GitHub CLI read access, "
                   "origin and document paths. Pause affected work. Do not substitute local rules.")
        if missing:
            message += " Missing or empty: " + ", ".join(missing)
        status = 1
    if args.hook:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": message}}))
        return 0
    print(message, file=sys.stderr if status else sys.stdout)
    return status


if __name__ == "__main__":
    raise SystemExit(main())
