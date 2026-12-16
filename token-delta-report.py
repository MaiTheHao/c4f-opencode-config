#!/usr/bin/env python3
"""Token delta report: BEFORE = git HEAD blob, AFTER = current working tree.

Covers the 8 files touched by the 90/10 execution-model change
(builder/planner restructure + subagent compatibility + writing-plans layout).

Token counter: tiktoken (cl100k_base) if installed, otherwise a regex
estimator that mimics BPE splitting (words, numbers, punctuation, code runs).
"""

import os
import re
import subprocess
import sys

REPOS = {
    "config": "/home/maithehao/.config/opencode",
    "skills": "/home/maithehao/.agents/skills",
}

FILES = [
    ("config", "agents/slaves/builder.md"),
    ("config", "agents/slaves/planner.md"),
    ("config", "agents/slaves/sub/critic.md"),
    ("config", "agents/slaves/sub/reviewer.md"),
    ("config", "agents/slaves/sub/analyzer.md"),
    ("config", "agents/slaves/sub/worker.md"),
    ("skills", "writing-plans/SKILL.md"),
    ("skills", "writing-plans/references/artifact-layout.md"),
]

# --- token counting ---------------------------------------------------------

try:
    import tiktoken  # type: ignore

    _ENC = tiktoken.get_encoding("cl100k_base")

    def count_tokens(text: str) -> int:
        return len(_ENC.encode(text))

    COUNTER = "tiktoken/cl100k_base"
except ImportError:
    # Heuristic fallback: BPE-like chunking; each chunk counts as 1 token.
    # Accuracy vs cl100k on English/technical markdown is typically ~±10%.
    def _chunks(text: str):
        for m in re.finditer(r"[A-Za-z_]+|\d+|[^\w\s]|\s+", text):
            s = m.group(0)
            if s.isspace():
                yield "\n" if "\n" in s else " "
            elif len(s) > 8:
                for i in range(0, len(s), 4):
                    yield s[i : i + 4]
            else:
                yield s

    def count_tokens(text: str) -> int:
        return sum(1 for _ in _chunks(text))

    COUNTER = "heuristic (tiktoken not installed)"


# --- frontmatter stripping ---------------------------------------------------

def strip_frontmatter(text: str) -> str:
    """Drop the leading YAML frontmatter block (--- ... ---) from a .md file."""
    if not text.startswith("---"):
        return text
    end = text.find("\n---", 3)
    if end == -1:
        return text
    # keep everything after the closing fence line
    rest = text[end + 1:]
    nl = rest.find("\n")
    return rest[nl + 1:] if nl != -1 else rest


# --- git helpers ------------------------------------------------------------

def head_text(repo: str, path: str):
    r = subprocess.run(
        ["git", "-C", REPOS[repo], "show", f"HEAD:{path}"],
        capture_output=True, text=True,
    )
    return strip_frontmatter(r.stdout) if r.returncode == 0 else None


def worktree_text(repo: str, path: str) -> str:
    with open(os.path.join(REPOS[repo], path), encoding="utf-8") as f:
        return strip_frontmatter(f.read())


# --- report -----------------------------------------------------------------

def main() -> int:
    rows, tot_b, tot_a = [], 0, 0
    for repo, path in FILES:
        before_txt = head_text(repo, path)
        if before_txt is None:
            rows.append((path, None, None, None, None, "not in HEAD"))
            continue
        after_txt = worktree_text(repo, path)
        b, a = count_tokens(before_txt), count_tokens(after_txt)
        d = a - b
        pct = (d / b * 100) if b else 0.0
        rows.append((path, b, a, d, pct, ""))
        tot_b, tot_a = tot_b + b, tot_a + a

    name_w = max(len(r[0]) for r in rows) + 2
    print(f"Token counter: {COUNTER}")
    print("Baseline: git HEAD (before)  vs  working tree (after)")
    print("Scope: markdown body only — YAML frontmatter excluded on both sides")
    print()
    hdr = f"{'File':<{name_w}}{'Before':>9}{'After':>9}{'Delta':>8}{'%':>9}  Note"
    print(hdr)
    print("-" * len(hdr))
    for path, b, a, d, pct, note in rows:
        if b is None:
            print(f"{path:<{name_w}}{'-':>9}{'-':>9}{'-':>8}{'-':>9}  {note}")
            continue
        print(f"{path:<{name_w}}{b:>9}{a:>9}{d:>+8}{pct:>+8.1f}%")
    print("-" * len(hdr))
    td = tot_a - tot_b
    tp = (td / tot_b * 100) if tot_b else 0.0
    print(f"{'TOTAL':<{name_w}}{tot_b:>9}{tot_a:>9}{td:>+8}{tp:>+8.1f}%")
    print()
    print("Caveat: for the config repo, HEAD may already contain pre-existing")
    print("uncommitted work from earlier sessions; the delta is measured")
    print("against HEAD, not against this task's start point.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
