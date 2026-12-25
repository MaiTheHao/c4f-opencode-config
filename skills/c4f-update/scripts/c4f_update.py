#!/usr/bin/env python3
"""Version-check and fast-forward update for the C4F repos, plus approval-gated
cross-harness sync.

Three commands:
    status   read-only preflight + divergence + verdict (replaces 4-6 hand-written git calls)
    install  clone what is missing, fast-forward what is behind, install deps when
             node_modules is missing or package.json/lockfile changed, seed config
    cross    mirror cross-harness/ skills and merge the opencode MCP entry into
             Claude Code, Codex and Antigravity (only after the user approves)

The script never stashes, resets, cleans, checks out, or resolves conflicts. Anything
beyond a clean fast-forward is manual on purpose; see references/manual-update.md.

Exit codes: 0 ok, 10 update available, 11 manual action required, 20 fatal.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

EXIT_OK, EXIT_ACTION, EXIT_MANUAL, EXIT_FATAL = 0, 10, 11, 20

VERDICT_EXIT = {
    "up-to-date": EXIT_OK,
    "local-changes": EXIT_OK,
    "ready": EXIT_ACTION,
    "ahead-only": EXIT_MANUAL,
    "diverged": EXIT_MANUAL,
    "dirty": EXIT_MANUAL,
    "untracked-clash": EXIT_MANUAL,
    "detached-head": EXIT_FATAL,
    "wrong-origin": EXIT_FATAL,
    "wrong-branch": EXIT_FATAL,
    "no-origin": EXIT_FATAL,
    "in-progress": EXIT_FATAL,
    "not-a-repo": EXIT_FATAL,
}

FATAL_VERDICTS = {v for v, code in VERDICT_EXIT.items() if code == EXIT_FATAL}
MAX_INCOMING = 8
IN_PROGRESS_MARKERS = ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply")
DEPS_FILES = ("package.json", "package-lock.json", "npm-shrinkwrap.json")
DEPS_STAMP = ".c4f-deps.json"
DEPS_STAMP_VERSION = 1


# --------------------------------------------------------------------------- targets


@dataclass(frozen=True)
class Target:
    name: str
    path: Path
    origin: str | None
    branch: str = ""
    role: str = "custom"

    @property
    def label(self) -> str:
        home = Path.home()
        try:
            rel = self.path.relative_to(home)
            return f"~/{rel}"
        except ValueError:
            return str(self.path)


def default_targets() -> list[Target]:
    home = Path.home()
    main = home / ".config" / "opencode"
    if os.name == "nt" and not (main / ".git").exists():
        appdata = os.environ.get("APPDATA")
        if appdata and (Path(appdata) / "opencode" / ".git").exists():
            main = Path(appdata) / "opencode"
    return [
        Target(
            "c4f-opencode-config",
            main,
            "https://github.com/MaiTheHao/c4f-opencode-config.git",
            "master",
            "main",
        ),
        Target(
            "c4f-agent-skills",
            home / ".agents" / "skills",
            "https://github.com/MaiTheHao/c4f-agent-skills.git",
            "master",
            "skills",
        ),
    ]


def targets_from_args(repos: list[str] | None) -> list[Target]:
    if not repos:
        return default_targets()
    known = {t.path.resolve(): t for t in default_targets()}
    out = []
    for raw in repos:
        path = Path(raw).expanduser().resolve()
        out.append(known.get(path, Target(path.name or str(path), path, None)))
    return out


# --------------------------------------------------------------------------- git


def git(repo: Path, *args: str, timeout: int = 60, strip: bool = True) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo), *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            errors="replace",
        )
    except FileNotFoundError:
        sys.stderr.write("fatal: git is not on PATH\n")
        raise SystemExit(EXIT_FATAL)
    except subprocess.TimeoutExpired:
        return 124, "", f"timeout after {timeout}s: git {' '.join(args)}"
    out = proc.stdout.strip() if strip else proc.stdout
    return proc.returncode, out, proc.stderr.strip()


def normalize_origin(url: str) -> str:
    url = url.strip().rstrip("/")
    if url.endswith(".git"):
        url = url[:-4]
    url = re.sub(r"^[a-z+]+://", "", url, flags=re.I)
    url = re.sub(r"^[^@/]+@", "", url)
    url = url.replace(":", "/", 1) if re.match(r"^[^/]+:", url) else url
    return url.lower()


def _parse_porcelain(raw: str) -> tuple[list[str], list[str]]:
    """Split `status --porcelain -z` into (tracked changes, untracked paths)."""
    tracked: list[str] = []
    untracked: list[str] = []
    entries = raw.split("\0")
    index = 0
    while index < len(entries):
        entry = entries[index]
        index += 1
        if not entry:
            continue
        code, path = entry[:2], entry[3:]
        if "R" in code or "C" in code:
            index += 1  # the rename/copy source follows as its own record
        if code == "??":
            untracked.append(path)
        elif code != "!!":
            tracked.append(f"{code} {path}")
    return tracked, untracked


@dataclass
class Snapshot:
    target: Target
    is_repo: bool = False
    branch: str = ""
    origin: str = ""
    origin_ok: bool | None = None
    head: str = ""
    head_line: str = ""
    in_progress: list[str] = field(default_factory=list)
    ahead: int = 0
    behind: int = 0
    tracked: list[str] = field(default_factory=list)
    untracked: list[str] = field(default_factory=list)
    clash: list[str] = field(default_factory=list)
    incoming: list[str] = field(default_factory=list)
    fetch_error: str = ""
    verdict: str = ""


def collect(target: Target, do_fetch: bool = True) -> Snapshot:
    snap = Snapshot(target=target)
    repo = target.path
    if not repo.is_dir():
        snap.verdict = "not-a-repo"
        return snap
    if git(repo, "rev-parse", "--is-inside-work-tree")[1] != "true":
        snap.verdict = "not-a-repo"
        return snap
    snap.is_repo = True

    snap.branch = git(repo, "rev-parse", "--abbrev-ref", "HEAD")[1] or "HEAD"
    code, out, _ = git(repo, "remote", "get-url", "origin")
    snap.origin = out if code == 0 else ""
    if target.origin is None:
        snap.origin_ok = None
    elif not snap.origin:
        snap.origin_ok = False
    else:
        snap.origin_ok = normalize_origin(snap.origin) == normalize_origin(target.origin)

    code, out, _ = git(repo, "log", "-1", "--format=%h|%cs|%s")
    if code == 0 and out:
        short, date, subject = (out.split("|", 2) + ["", ""])[:3]
        snap.head, snap.head_line = short, f"{short}  {date}  {subject}"
    else:
        snap.head = git(repo, "rev-parse", "--short", "HEAD")[1]

    code, git_dir, _ = git(repo, "rev-parse", "--absolute-git-dir")
    if code == 0 and git_dir:
        base = Path(git_dir)
        snap.in_progress = [marker for marker in IN_PROGRESS_MARKERS if (base / marker).exists()]

    if do_fetch and snap.origin and snap.origin_ok is not False:
        code, _, err = git(repo, "fetch", "origin", timeout=120)
        if code != 0:
            snap.fetch_error = err.splitlines()[0] if err else f"git fetch exited {code}"

    remote_ref = f"origin/{snap.branch}"
    if snap.branch not in ("", "HEAD"):
        code, counts, _ = git(repo, "rev-list", "--left-right", "--count",
                              f"{snap.branch}...{remote_ref}")
        parts = counts.replace("\t", " ").split() if code == 0 else []
        if len(parts) == 2 and all(p.isdigit() for p in parts):
            snap.ahead, snap.behind = int(parts[0]), int(parts[1])
        if snap.behind:
            _, log, _ = git(repo, "log", f"-n{MAX_INCOMING}", "--oneline", "--no-decorate",
                            f"{snap.branch}..{remote_ref}")
            snap.incoming = [line[:100] for line in log.splitlines() if line.strip()]

    _, porcelain, _ = git(repo, "status", "--porcelain", "-z", strip=False)
    snap.tracked, snap.untracked = _parse_porcelain(porcelain)

    if snap.behind and snap.untracked:
        _, tree, _ = git(repo, "ls-tree", "-r", "--name-only", remote_ref)
        upstream_paths = set(tree.splitlines())
        for path in snap.untracked:
            if path.endswith("/"):
                if any(p.startswith(path) for p in upstream_paths):
                    snap.clash.append(path)
            elif path in upstream_paths:
                snap.clash.append(path)

    snap.verdict = _verdict(snap)
    return snap


def _verdict(snap: Snapshot) -> str:
    if not snap.is_repo:
        return "not-a-repo"
    if snap.branch == "HEAD":
        return "detached-head"
    if snap.in_progress:
        return "in-progress"
    if not snap.origin:
        return "no-origin"
    if snap.origin_ok is False:
        return "wrong-origin"
    if snap.target.branch and snap.branch != snap.target.branch:
        return "wrong-branch"
    if snap.ahead and snap.behind:
        return "diverged"
    if snap.ahead:
        return "ahead-only"
    if not snap.behind:
        # Nothing to pull, so local work cannot be harmed by an update.
        return "local-changes" if (snap.tracked or snap.untracked) else "up-to-date"
    if snap.tracked:
        return "dirty"
    if snap.clash:
        return "untracked-clash"
    return "ready"


# --------------------------------------------------------------------------- rendering


def _print_snapshot(snap: Snapshot, verbose: bool) -> None:
    header = f"{snap.target.name}  {snap.target.label}"
    if snap.verdict == "not-a-repo":
        print(f"{header}\n  verdict   not-a-repo — {ADVICE['not-a-repo']}")
        return
    if not verbose:
        bits = [snap.branch or "?", snap.head or "-", f"{snap.ahead}/{snap.behind}", _tree_word(snap), snap.verdict]
        print(f"{header}\n  {' · '.join(bits)}")
        return
    print(header)
    origin = snap.origin or "(none)"
    ok = "" if snap.origin_ok is None else ("  ok" if snap.origin_ok else "  EXPECTED " + (snap.target.origin or ""))
    print(f"  origin    {origin}{ok}")
    print(f"  branch    {snap.branch}   head  {snap.head_line}")
    print(f"  delta     {snap.ahead} ahead / {snap.behind} behind   tree {_tree_word(snap)}")
    if snap.in_progress:
        print(f"  state     in progress: {', '.join(snap.in_progress)}")
    if snap.fetch_error:
        print(f"  fetch     failed: {snap.fetch_error}")
    if snap.verdict != "up-to-date" and snap.tracked:
        for line in snap.tracked[:6]:
            print(f"  dirty     {line}")
        if len(snap.tracked) > 6:
            print(f"  dirty     (+{len(snap.tracked) - 6} more)")
    if snap.clash:
        for path in snap.clash[:6]:
            print(f"  clash     untracked path is also upstream: {path}")
    if snap.incoming:
        print(f"  incoming  {snap.behind} commit(s):")
        for line in snap.incoming[:MAX_INCOMING]:
            print(f"    {line}")
        if snap.behind > MAX_INCOMING:
            print(f"    (+{snap.behind - MAX_INCOMING} more)")
    print(f"  verdict   {snap.verdict} — {ADVICE.get(snap.verdict, '')}")


def _tree_word(snap: Snapshot) -> str:
    parts = []
    if snap.tracked:
        parts.append(f"{len(snap.tracked)} modified")
    if snap.untracked:
        parts.append(f"{len(snap.untracked)} untracked")
    return ", ".join(parts) if parts else "clean"


ADVICE = {
    "up-to-date": "nothing to do",
    "local-changes": "nothing to pull; local changes only",
    "ready": "clean fast-forward possible -> run install",
    "ahead-only": "local commits not pushed; ask whether they are intentional",
    "diverged": "manual: preserve local work, then rebase (references/manual-update.md)",
    "dirty": "manual: commit or stash tracked edits first (references/manual-update.md)",
    "untracked-clash": "manual: rename clashing untracked file(s) before pulling",
    "wrong-origin": "point the clone at the expected origin before anything else",
    "wrong-branch": "checkout the expected branch",
    "no-origin": "no origin remote configured",
    "in-progress": "finish or abort the pending merge/rebase/cherry-pick first",
    "detached-head": "checkout the branch before updating",
    "not-a-repo": "path missing or not a git work tree",
}


def _summary(snaps: list[Snapshot]) -> int:
    counts: dict[str, int] = {}
    for snap in snaps:
        counts[snap.verdict] = counts.get(snap.verdict, 0) + 1
    parts = [f"{n} {verdict}" for verdict, n in counts.items()]
    code = max((VERDICT_EXIT.get(s.verdict, EXIT_MANUAL) for s in snaps), default=EXIT_FATAL)
    next_step = {
        EXIT_OK: "nothing to do",
        EXIT_ACTION: "next: c4f_update.py install",
        EXIT_MANUAL: "next: manual flow (references/manual-update.md)",
        EXIT_FATAL: "next: fix the precondition first",
    }[code]
    print(f"\nSUMMARY  {len(snaps)} repo(s): {', '.join(parts)} -> {next_step}  (exit {code})")
    return code


# --------------------------------------------------------------------------- commands


def cmd_status(targets: list[Target], as_json: bool, do_fetch: bool) -> int:
    if len(targets) > 1:
        with ThreadPoolExecutor(max_workers=min(4, len(targets))) as pool:
            snaps = list(pool.map(lambda target: collect(target, do_fetch), targets))
    else:
        snaps = [collect(target, do_fetch) for target in targets]
    if as_json:
        print(json.dumps({"targets": [snap.__dict__ | {"target": snap.target.name, "path": str(snap.target.path),
                                                        "label": snap.target.label} for snap in snaps]}, indent=2,
                         default=str))
        return max((VERDICT_EXIT.get(s.verdict, EXIT_MANUAL) for s in snaps), default=EXIT_FATAL)
    for index, snap in enumerate(snaps):
        if index:
            print()
        _print_snapshot(snap, verbose=snap.verdict not in ("up-to-date", "local-changes"))
    return _summary(snaps)


CONFIG_TEMPLATE = """{
  "$schema": "https://opencode.ai/config.json",
  // Nested dispatch: a primary may dispatch a subagent that dispatches again.
  "experimental": { "subagent_depth": 2 }
}
"""


def _path_state(target: Target) -> tuple[bool, str]:
    """(can_proceed, state). Never moves, renames or deletes anything."""
    path = target.path
    if path.exists() and not path.is_dir():
        return False, "path exists and is not a directory"
    if not path.exists():
        return True, "missing"
    if not any(path.iterdir()):
        return True, "empty"
    if git(path, "rev-parse", "--is-inside-work-tree")[1] == "true":
        return True, "repo"
    return False, ("directory is not a git repo and is not empty — move it aside yourself, "
                   "then re-run install")


def _clone(target: Target) -> tuple[bool, str]:
    if target.origin is None:
        return False, "no origin configured for this target"
    target.path.parent.mkdir(parents=True, exist_ok=True)
    command = ["git", "clone", "--quiet"]
    if target.branch:
        command += ["--branch", target.branch]
    command += [target.origin, str(target.path)]
    try:
        proc = subprocess.run(command, capture_output=True, text=True, timeout=300, errors="replace")
    except subprocess.TimeoutExpired:
        return False, "git clone timed out"
    if proc.returncode != 0:
        lines = (proc.stderr or proc.stdout).strip().splitlines()
        return False, lines[0] if lines else f"git clone exited {proc.returncode}"
    return True, "cloned"


def _deps_fingerprint(repo: Path) -> str:
    digest = hashlib.sha256()
    for name in DEPS_FILES:
        try:
            data = (repo / name).read_bytes()
        except OSError:
            continue
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        digest.update(data)
        digest.update(b"\0")
    return digest.hexdigest()


def _deps_stamp_path(repo: Path) -> Path:
    return repo / "node_modules" / DEPS_STAMP


def _deps_stamp_matches(repo: Path, fingerprint: str) -> bool:
    try:
        data = json.loads(_deps_stamp_path(repo).read_text("utf-8"))
    except (OSError, ValueError):
        return False
    return (
        isinstance(data, dict)
        and data.get("version") == DEPS_STAMP_VERSION
        and data.get("fingerprint") == fingerprint
    )


def _write_deps_stamp(repo: Path, fingerprint: str) -> None:
    path = _deps_stamp_path(repo)
    temp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temp.write_text(json.dumps({"version": DEPS_STAMP_VERSION, "fingerprint": fingerprint}), "utf-8")
        os.replace(temp, path)
    except OSError:
        temp.unlink(missing_ok=True)


def _legacy_node_modules_current(repo: Path) -> bool:
    """Existing node_modules without a stamp is adopted only if npm's hidden
    lockfile is at least as new as the manifests it was installed from."""
    try:
        installed_at = (repo / "node_modules" / ".package-lock.json").stat().st_mtime
        return all((repo / name).stat().st_mtime <= installed_at
                   for name in DEPS_FILES if (repo / name).is_file())
    except OSError:
        return False


def _ensure_deps(repo: Path, enabled: bool) -> tuple[str, int]:
    if not (repo / "package.json").is_file():
        return "n/a", EXIT_OK
    node_modules = repo / "node_modules"
    fingerprint = _deps_fingerprint(repo)
    stamp_exists = _deps_stamp_path(repo).exists()

    if not node_modules.is_dir():
        reason = "node_modules missing"
    elif _deps_stamp_matches(repo, fingerprint):
        return "present (package.json unchanged)", EXIT_OK
    elif not stamp_exists and _legacy_node_modules_current(repo):
        _write_deps_stamp(repo, fingerprint)
        return "present (package.json unchanged)", EXIT_OK
    else:
        reason = "package.json/lockfile changed" if stamp_exists else "no dependency stamp"

    if not enabled:
        return f"skipped (--no-deps; {reason})", EXIT_OK
    npm = shutil.which("npm")
    if not npm:
        return "missing npm — install Node.js, then: npm --prefix " + str(repo) + " install", EXIT_MANUAL
    print(f"  deps       npm install ({reason}; first run can take minutes)", flush=True)
    try:
        proc = subprocess.run(
            [npm, "install", "--no-audit", "--no-fund"],
            cwd=repo, capture_output=True, text=True, timeout=600, errors="replace",
        )
    except subprocess.TimeoutExpired:
        return "npm install timed out — re-run install to resume", EXIT_MANUAL
    if proc.returncode != 0:
        lines = (proc.stderr or proc.stdout).strip().splitlines()
        return "npm install failed: " + (lines[-1][:120] if lines else f"exit {proc.returncode}"), EXIT_MANUAL
    # npm may rewrite the lockfile during install; stamp the post-install state.
    _write_deps_stamp(repo, _deps_fingerprint(repo))
    return f"installed (npm install; {reason})", EXIT_OK


def _ensure_config(repo: Path, enabled: bool) -> tuple[str, int]:
    path = repo / "opencode.jsonc"
    if path.exists():
        return "kept opencode.jsonc (exists)", EXIT_OK
    if not enabled:
        return "skipped (--no-config)", EXIT_OK
    try:
        with path.open("x", encoding="utf-8") as handle:
            handle.write(CONFIG_TEMPLATE)
    except FileExistsError:
        return "kept opencode.jsonc (exists)", EXIT_OK
    except OSError as exc:
        return f"could not write opencode.jsonc: {exc}", EXIT_MANUAL
    return "created opencode.jsonc (subagent_depth 2)", EXIT_OK


# --------------------------------------------------------------------------- cross-harness


@dataclass(frozen=True)
class HarnessInfo:
    key: str
    label: str
    present: bool


def _harnesses(home: Path | None = None) -> list[HarnessInfo]:
    """Mirror cross-harness/sync.py harness discovery (env overrides + defaults)."""
    home = home or Path.home()

    claude_env = os.environ.get("CLAUDE_CONFIG_DIR", "").strip()
    claude_root = Path(claude_env).expanduser() if claude_env else home / ".claude"
    claude_mcp = claude_root / ".claude.json" if claude_env else home / ".claude.json"

    codex_env = os.environ.get("CODEX_HOME", "").strip()
    codex_root = Path(codex_env).expanduser() if codex_env else home / ".codex"

    antigravity_env = os.environ.get("ANTIGRAVITY_CONFIG_DIR", "").strip()
    antigravity_root = Path(antigravity_env).expanduser() if antigravity_env else home / ".gemini" / "config"

    return [
        HarnessInfo("claude", "Claude Code", claude_root.is_dir() or claude_mcp.exists()),
        HarnessInfo("codex", "Codex", codex_root.is_dir()),
        HarnessInfo("antigravity", "Antigravity", antigravity_root.is_dir()),
    ]


def _cross_script_in(root: Path) -> Path | None:
    candidate = root / "cross-harness" / "sync.py"
    return candidate if candidate.is_file() else None


def find_cross_script(targets: list[Target]) -> Path | None:
    roots: list[Path] = [t.path for t in targets if t.role == "main"]
    roots += [t.path for t in targets]
    try:
        roots.append(Path(__file__).resolve().parents[3])
    except IndexError:
        pass
    roots.append(default_targets()[0].path)
    seen: set[str] = set()
    for root in roots:
        try:
            key = str(root.resolve())
        except OSError:
            continue
        if key in seen:
            continue
        seen.add(key)
        script = _cross_script_in(root)
        if script is not None:
            return script
    return None


def _cross_hint(repo: Path) -> list[str]:
    if _cross_script_in(repo) is None:
        return []
    present = [h for h in _harnesses() if h.present]
    if not present:
        return ["  cross      no external harness folder found (Claude Code, Codex, Antigravity)"]
    labels = ", ".join(h.label for h in present)
    return [f"  cross      available for {labels} — ask user for approval, then: c4f_update.py cross"]


def cmd_cross(targets: list[Target], harnesses: str | None, mcp_only: bool, no_mcp: bool,
              transport: str) -> int:
    script = find_cross_script(targets)
    if script is None:
        print("cross-harness  blocked")
        print("  script     cross-harness/sync.py not found — run `c4f_update.py install` first")
        print(f"\nSUMMARY  cross-harness=fatal  (exit {EXIT_FATAL})")
        return EXIT_FATAL

    if harnesses:
        spec = harnesses
    else:
        chosen = [h.key for h in _harnesses() if h.present]
        if not chosen:
            print("cross-harness  skipped")
            print("  harnesses  none detected (Claude Code, Codex, Antigravity) — "
                  "pass --harnesses all|claude,codex,antigravity")
            print(f"\nSUMMARY  cross-harness=ok  (exit {EXIT_OK})")
            return EXIT_OK
        spec = ",".join(chosen)

    try:
        rel = script.parent.relative_to(Path.home())
        label = f"~/{rel.as_posix()}"
    except ValueError:
        label = str(script.parent)
    print(f"cross-harness  {label}", flush=True)

    command = [sys.executable, str(script), "--source", str(script.parent), "--harnesses", spec]
    if mcp_only:
        command.append("--mcp-only")
    elif no_mcp:
        command.append("--no-mcp")
    command += ["--mcp-transport", transport]

    try:
        proc = subprocess.run(command)
    except OSError as exc:
        print(f"  sync       FAILED: {exc}")
        print(f"\nSUMMARY  cross-harness=fatal  (exit {EXIT_FATAL})")
        return EXIT_FATAL

    code = EXIT_OK if proc.returncode == 0 else EXIT_MANUAL
    state = "ok" if code == EXIT_OK else "action"
    print(f"\nSUMMARY  cross-harness={state}  (exit {code})")
    return code


STATE_VERSION = 1
UPDATE_STATE_FILENAME = "c4f-update-check-state.json"
LEGACY_UPDATE_STATE_FILENAME = "c4f-update-state.json"
MODEL_INSIGHTS_LEGACY_OVERRIDE_REL = Path("plugins/model-insights/model_insights.override.json")
MODEL_INSIGHTS_CANONICAL_OVERRIDE_REL = Path(
    "plugins/c4f-plugin/src/modules/model-insights/model_insights.override.json"
)


def _update_state_dir() -> Path:
    base = os.environ.get("XDG_CACHE_HOME")
    if not base and os.name == "nt":
        base = os.environ.get("LOCALAPPDATA")
    root = Path(base).expanduser() if base else Path.home() / ".cache"
    return root / "opencode"


def update_state_file() -> Path:
    """Canonical advisory cache the c4f-plugin update check reads."""
    return _update_state_dir() / UPDATE_STATE_FILENAME


def legacy_update_state_file() -> Path:
    """Pre-v3.5 advisory cache path, still read when the canonical file is absent."""
    return _update_state_dir() / LEGACY_UPDATE_STATE_FILENAME


def forget_update_cache(targets: list[Target]) -> str | None:
    """Drop the advisory entries of the repos this run changed.

    The plugin caches ahead/behind counts for 30 minutes, so without this a repo
    that was just updated is still announced as behind on the next start. Repos
    this run did not touch keep their entries. The canonical state file is read
    first, falling back to the legacy v3.4 filename, and the canonical file is
    always (re)written with a refreshed `checkedAt`. Best-effort: an unreadable
    or foreign cache file is already ignored by the plugin, so it is left alone
    and never fails an install. Returns a line to print only when the file
    changed (or could not be rewritten).
    """
    canonical = update_state_file()
    legacy = legacy_update_state_file()
    data = None
    for file in (canonical, legacy):
        try:
            candidate = json.loads(file.read_text("utf-8"))
        except (OSError, ValueError):
            continue
        if (isinstance(candidate, dict)
                and candidate.get("version") == STATE_VERSION
                and isinstance(candidate.get("repos"), list)):
            data = candidate
            break
    if data is None:
        return None

    names = {target.name for target in targets}
    dropped: set[str] = set()
    kept = []
    for repo in data["repos"]:
        name = repo.get("name") if isinstance(repo, dict) else None
        if isinstance(name, str) and name in names:
            dropped.add(name)
            continue
        kept.append(repo)
    if not dropped:
        return None

    data["repos"] = kept
    data["checkedAt"] = int(time.time() * 1000)
    file = canonical
    temp = file.with_name(f"{file.name}.{os.getpid()}.tmp")
    try:
        file.parent.mkdir(parents=True, exist_ok=True)
        temp.write_text(json.dumps(data, indent=2), "utf-8")
        os.replace(temp, file)
    except OSError:
        temp.unlink(missing_ok=True)
        return "skipped — state file not writable, the cached counts are stale"
    return f"dropped {', '.join(sorted(dropped))} — next refresh re-probes"


def _repo_roots(repo_root: Path) -> list[Path]:
    root = Path(repo_root)
    roots = [root]
    try:
        expanded = Path(str(repo_root)).expanduser()
    except (OSError, RuntimeError):
        expanded = root
    if expanded != root:
        roots.append(expanded)
    return roots


def migrate_model_insights_override(repo_root: Path) -> list[str]:
    """Non-destructively copy the legacy model-insights user override.

    Called after a successful main-repo install/pull. Never overwrites an
    existing canonical override, never deletes the legacy copy, and never
    raises so it cannot fail an install. Returns `migrate    ...` lines.
    """
    lines: list[str] = []
    try:
        for root in _repo_roots(repo_root):
            legacy = root / MODEL_INSIGHTS_LEGACY_OVERRIDE_REL
            if not legacy.is_file():
                continue
            canonical = root / MODEL_INSIGHTS_CANONICAL_OVERRIDE_REL
            try:
                legacy_bytes = legacy.read_bytes()
            except OSError as exc:
                lines.append(
                    f"migrate    could not read {MODEL_INSIGHTS_LEGACY_OVERRIDE_REL.as_posix()}: {exc}"
                )
                return lines
            if canonical.exists():
                try:
                    canonical_bytes = canonical.read_bytes()
                except OSError:
                    canonical_bytes = None
                if canonical_bytes == legacy_bytes:
                    lines.append("migrate    override already canonical (legacy copy kept)")
                else:
                    lines.append(
                        "migrate    CONFLICT: both legacy and canonical override exist; kept both — reconcile manually"
                    )
                return lines
            temp = canonical.with_name(f".{canonical.name}.{os.getpid()}.tmp")
            try:
                canonical.parent.mkdir(parents=True, exist_ok=True)
                temp.write_bytes(legacy_bytes)
                os.replace(temp, canonical)
            except OSError as exc:
                temp.unlink(missing_ok=True)
                lines.append(
                    f"migrate    could not copy override to {MODEL_INSIGHTS_CANONICAL_OVERRIDE_REL.parent.as_posix()}/: {exc}"
                )
                return lines
            lines.append(
                "migrate    model_insights.override.json -> plugins/c4f-plugin/src/modules/model-insights/"
            )
            lines.append(
                "migrate    legacy copy kept at plugins/model-insights/model_insights.override.json — remove after verifying the new path"
            )
            return lines
        return lines
    except Exception as exc:  # noqa: BLE001 - migration must never fail an install
        return [f"migrate    skipped ({exc})"]


def _install_one(target: Target, deps: bool, config: bool,
                 changed_repos: set[str]) -> tuple[int, list[str]]:
    lines: list[str] = []
    code = EXIT_OK
    ready, state = _path_state(target)
    if not ready:
        return EXIT_MANUAL, [f"  blocked    {state}"]

    cloned = False
    installed_ok = False
    if state in ("missing", "empty"):
        ok, message = _clone(target)
        if not ok:
            return EXIT_MANUAL, [f"  clone      FAILED: {message}"]
        cloned = True
        installed_ok = True
        changed_repos.add(target.name)
        lines.append(f"  clone      ok -> {git(target.path, 'rev-parse', '--short', 'HEAD')[1]}")

    snap = collect(target, do_fetch=not cloned)
    branch = target.branch or snap.branch
    if snap.verdict in FATAL_VERDICTS:
        code = EXIT_FATAL
        lines.append(f"  state      {snap.verdict} — {ADVICE.get(snap.verdict, '')}")
    elif snap.verdict == "ready":
        old = snap.head
        rc, out, err = git(target.path, "pull", "--ff-only", "origin", branch, timeout=180)
        if rc != 0:
            code = EXIT_MANUAL
            lines.append(f"  update     FAILED: {err or out}")
        else:
            installed_ok = True
            new = git(target.path, "rev-parse", "--short", "HEAD")[1]
            _, commits, _ = git(target.path, "rev-list", "--count", f"{old}..{new}")
            _, files, _ = git(target.path, "diff", "--name-only", f"{old}..{new}")
            changed = [line for line in files.splitlines() if line.strip()]
            changed_repos.add(target.name)
            lines.append(f"  update     {old} -> {new}  ({commits or '0'} commit(s), {len(changed)} file(s))")
            lines.extend(f"    {path}" for path in changed[:8])
            if len(changed) > 8:
                lines.append(f"    (+{len(changed) - 8} more)")
    elif snap.verdict in ("up-to-date", "local-changes"):
        installed_ok = True
        lines.append(f"  state      {snap.verdict} at {snap.head}")
    else:
        code = EXIT_MANUAL
        lines.append(f"  state      {snap.verdict} — {ADVICE.get(snap.verdict, '')}")

    if not snap.is_repo or code == EXIT_FATAL:
        return code, lines

    dep_state, dep_code = _ensure_deps(target.path, deps)
    lines.append(f"  deps       {dep_state}")
    code = max(code, dep_code)
    if target.role == "main":
        cfg_state, cfg_code = _ensure_config(target.path, config)
        lines.append(f"  config     {cfg_state}")
        code = max(code, cfg_code)
        if installed_ok:
            try:
                migrate_lines = migrate_model_insights_override(target.path)
            except Exception as exc:  # noqa: BLE001 - migration must never fail an install
                migrate_lines = [f"migrate    skipped ({exc})"]
            lines.extend(f"  {line}" for line in migrate_lines)
        missing = [n for n in ("cli.json", "service.json") if not (target.path / n).exists()]
        if missing:
            lines.append(f"  local      {', '.join(missing)} absent — credentials, created by the OpenCode CLI, never from git")
        lines.extend(_cross_hint(target.path))
    return code, lines


def cmd_install(targets: list[Target], deps: bool, config: bool) -> int:
    changed_repos: set[str] = set()
    codes: list[int] = []
    for index, target in enumerate(targets):
        if index:
            print()
        print(f"{target.name}  {target.label}", flush=True)
        code, lines = _install_one(target, deps, config, changed_repos)
        codes.append(code)
        for line in lines:
            print(line)

    cache_line = forget_update_cache([t for t in targets if t.name in changed_repos]) if changed_repos else None
    if cache_line:
        print()
        print(f"cache      {cache_line}")

    code = EXIT_FATAL if EXIT_FATAL in codes else (EXIT_MANUAL if EXIT_MANUAL in codes else EXIT_OK)

    states = ["ok" if c == EXIT_OK else ("fatal" if c == EXIT_FATAL else "action") for c in codes]
    summary = ", ".join(f"{t.name}={s}" for t, s in zip(targets, states))
    print(f"\nSUMMARY  {summary}  (exit {code})")
    return code


# --------------------------------------------------------------------------- cli


def main(argv: list[str]) -> int:
    if not shutil.which("git"):
        sys.stderr.write("fatal: git is not on PATH\n")
        return EXIT_FATAL
    parser = argparse.ArgumentParser(
        prog="c4f_update.py",
        description="Bootstrap and update the C4F config repositories.",
    )
    parser.add_argument("--repo", action="append", metavar="PATH",
                        help="target repo (repeatable); default: both known C4F repos")
    sub = parser.add_subparsers(dest="command", required=True)

    status = sub.add_parser("status", help="read-only preflight + verdict")
    status.add_argument("--json", action="store_true")
    status.add_argument("--no-fetch", action="store_true", help="skip git fetch (offline)")

    install = sub.add_parser("install", help="clone what is missing, fast-forward what is behind, "
                                              "install deps, seed config")
    install.add_argument("--only", choices=["both", "main", "skills"], default="both",
                         help="limit to one of the two known repos (default: both)")
    install.add_argument("--no-deps", action="store_true", help="skip npm install")
    install.add_argument("--no-config", action="store_true", help="do not seed opencode.jsonc")

    cross = sub.add_parser("cross", help="sync cross-harness skills + opencode MCP config into "
                                         "Claude Code, Codex and Antigravity (user approval required)")
    cross.add_argument("--harnesses", metavar="SPEC", default=None,
                       help="comma-separated claude,codex,antigravity or all "
                            "(default: detected harness folders)")
    cross_mode = cross.add_mutually_exclusive_group()
    cross_mode.add_argument("--no-mcp", action="store_true", help="sync only skill folders")
    cross_mode.add_argument("--mcp-only", action="store_true", help="sync only the MCP config")
    cross.add_argument("--mcp-transport", choices=("stdio", "http"), default="stdio",
                       help="MCP transport to register (default: stdio proxy)")

    args = parser.parse_args(argv)
    if args.repo and getattr(args, "only", "both") != "both":
        parser.error("--only applies to the two known repos; do not combine it with --repo")

    targets = targets_from_args(args.repo)
    if args.command == "install" and not args.repo:
        targets = [t for t in targets if args.only == "both" or t.role == args.only]

    if args.command == "status":
        return cmd_status(targets, args.json, not args.no_fetch)
    if args.command == "cross":
        return cmd_cross(targets, args.harnesses, args.mcp_only, args.no_mcp, args.mcp_transport)
    return cmd_install(targets, not args.no_deps, not args.no_config)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
