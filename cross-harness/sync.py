#!/usr/bin/env python3
"""Cross-harness skill sync TUI.

Shows a terminal UI to pick which harness skill folders (Claude, Codex,
Antigravity) should receive the skill folders found next to this script.
Works on Linux, macOS, and Windows using only the Python standard library.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

try:
    import tomllib
except ImportError:  # pragma: no cover - Python < 3.11 fallback
    tomllib = None


@dataclass(frozen=True)
class Harness:
    key: str
    label: str
    skills_dir: Path
    mcp_config: Path | None = None
    mcp_format: str = "json"


@dataclass
class SyncOutcome:
    harness: str
    skill: str
    action: str
    path: Path
    error: str = ""


# ---------------------------------------------------------------------------
# Discovery & Sync
# ---------------------------------------------------------------------------

def _env_path(name: str, default: Path) -> Path:
    raw = os.environ.get(name, "").strip()
    return Path(raw).expanduser() if raw else default


def harness_targets(home: Path) -> list[Harness]:
    """Resolve per-OS default skill & MCP config paths for each supported harness."""
    claude_env = os.environ.get("CLAUDE_CONFIG_DIR", "").strip()
    claude_root = Path(claude_env).expanduser() if claude_env else home / ".claude"
    claude_mcp = (
        claude_root / ".claude.json" if claude_env else home / ".claude.json"
    )
    codex_root = _env_path("CODEX_HOME", home / ".codex")
    antigravity_root = _env_path(
        "ANTIGRAVITY_CONFIG_DIR", home / ".gemini" / "config"
    )
    cursor_root = _env_path("CURSOR_CONFIG_DIR", home / ".cursor")
    return [
        Harness(
            "claude",
            "Claude Code",
            claude_root / "skills",
            mcp_config=claude_mcp,
            mcp_format="json",
        ),
        Harness(
            "codex",
            "Codex",
            codex_root / "skills",
            mcp_config=codex_root / "config.toml",
            mcp_format="toml",
        ),
        Harness(
            "antigravity",
            "Antigravity",
            antigravity_root / "skills",
            mcp_config=antigravity_root / "mcp_config.json",
            mcp_format="json",
        ),
        Harness(
            "cursor",
            "Cursor",
            cursor_root / "skills",
            mcp_config=cursor_root / "mcp.json",
            mcp_format="json",
        ),
    ]


def discover_skills(source: Path) -> list[Path]:
    if not source.is_dir():
        return []
    return sorted(
        (
            entry
            for entry in source.iterdir()
            if entry.is_dir()
            and not entry.name.startswith(".")
            and (entry / "SKILL.md").is_file()
        ),
        key=lambda path: path.name.lower(),
    )


def _exists_any(path: Path) -> bool:
    return path.exists() or path.is_symlink()


def _remove_path(path: Path) -> None:
    if path.is_symlink() or path.is_file():
        path.unlink()
    elif path.is_dir():
        shutil.rmtree(path)
    elif path.exists():
        path.unlink()


# ---------------------------------------------------------------------------
# Manifest, Hashing & Drift Detection
# ---------------------------------------------------------------------------

MANIFEST_VERSION = 1
EXCLUDED_ARTIFACT_NAMES = frozenset(
    {".git", "node_modules", "__pycache__", ".DS_Store"}
)
EXCLUDED_ARTIFACT_SUFFIXES = (".pyc",)
_COPY_IGNORE = shutil.ignore_patterns(
    ".git", "node_modules", "__pycache__", ".DS_Store", "*.pyc"
)


def _is_excluded_artifact(name: str) -> bool:
    return name in EXCLUDED_ARTIFACT_NAMES or name.endswith(
        EXCLUDED_ARTIFACT_SUFFIXES
    )


def manifest_path(home: Path, override: Path | str | None = None) -> Path:
    """Resolve the cross-harness state manifest path."""
    if override is not None and str(override).strip():
        return Path(override).expanduser()
    raw = os.environ.get("OPENCODE_CROSS_HARNESS_MANIFEST", "").strip()
    if raw:
        return Path(raw).expanduser()
    xdg = os.environ.get("XDG_STATE_HOME", "").strip()
    base = Path(xdg).expanduser() if xdg else home / ".local" / "state"
    return base / "opencode" / "cross-harness-manifest.json"


default_manifest_path = manifest_path


def _empty_manifest() -> dict[str, object]:
    return {"version": MANIFEST_VERSION, "harnesses": {}}


def load_manifest(path: Path) -> dict[str, object]:
    if not path.is_file():
        return _empty_manifest()
    raw = path.read_text(encoding="utf-8")
    if not raw.strip():
        return _empty_manifest()
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise ValueError(f"Invalid cross-harness manifest {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"Invalid cross-harness manifest {path}: expected object.")
    if not isinstance(data.get("harnesses"), dict):
        data["harnesses"] = {}
    data.setdefault("version", MANIFEST_VERSION)
    return data


def save_manifest(path: Path, manifest: dict[str, object]) -> None:
    rendered = json.dumps(manifest, indent=2, ensure_ascii=False, sort_keys=False)
    _atomic_write_text(path, rendered + "\n")


def _manifest_harness_bucket(
    manifest: dict[str, object], harness_key: str, *, create: bool = True
) -> dict[str, object] | None:
    harnesses = manifest.setdefault("harnesses", {}) if create else manifest.get(
        "harnesses", {}
    )
    if not isinstance(harnesses, dict):
        return None
    bucket = harnesses.get(harness_key)
    if bucket is None:
        if not create:
            return None
        bucket = {"skills": {}}
        harnesses[harness_key] = bucket
    if not isinstance(bucket, dict):
        if not create:
            return None
        bucket = {"skills": {}}
        harnesses[harness_key] = bucket
    if not isinstance(bucket.get("skills"), dict):
        bucket["skills"] = {}
    return bucket


def _manifest_skill_hash(
    manifest: dict[str, object], harness_key: str, skill_name: str
) -> str | None:
    bucket = _manifest_harness_bucket(manifest, harness_key, create=False)
    if not bucket:
        return None
    skills = bucket.get("skills")
    if not isinstance(skills, dict):
        return None
    record = skills.get(skill_name)
    if isinstance(record, dict):
        value = record.get("hash")
        return value if isinstance(value, str) else None
    if isinstance(record, str):
        return record
    return None


def _manifest_skill_names(
    manifest: dict[str, object], harness_key: str
) -> dict[str, str | None]:
    bucket = _manifest_harness_bucket(manifest, harness_key, create=False)
    if not bucket:
        return {}
    skills = bucket.get("skills")
    if not isinstance(skills, dict):
        return {}
    names: dict[str, str | None] = {}
    for name in skills:
        if isinstance(name, str):
            names[name] = _manifest_skill_hash(manifest, harness_key, name)
    return names


def _iter_tree_entries(root: Path) -> list[tuple[str, str, str | Path]]:
    """Return sorted (relative_path, kind, data) entries ignoring artifacts.

    kind is one of 'D' (directory), 'F' (regular file) or 'L' (symlink).
    Symlinks are recorded with their raw link target and never followed.
    """
    entries: list[tuple[str, str, str | Path]] = []

    def walk(directory: Path, prefix: str) -> None:
        try:
            children = sorted(directory.iterdir(), key=lambda p: p.name)
        except OSError:
            return
        for child in children:
            name = child.name
            if _is_excluded_artifact(name):
                continue
            rel = f"{prefix}{name}" if not prefix else f"{prefix}/{name}"
            try:
                is_link = child.is_symlink()
            except OSError:
                is_link = False
            if is_link:
                try:
                    target = os.readlink(child)
                except OSError:
                    target = ""
                entries.append((rel, "L", target))
                continue
            try:
                is_dir = child.is_dir()
            except OSError:
                is_dir = False
            if is_dir:
                entries.append((rel, "D", ""))
                walk(child, rel)
            else:
                try:
                    is_file = child.is_file()
                except OSError:
                    is_file = False
                if is_file:
                    entries.append((rel, "F", child))

    if root.is_symlink() or not root.is_dir():
        return entries
    walk(root, "")
    entries.sort(key=lambda item: item[0])
    return entries


def _validate_skill_symlinks(root: Path) -> None:
    """Reject symlinks that escape the skill directory or are absolute.

    Only relative symlinks resolving strictly inside ``root.resolve()`` are
    allowed. This prevents a malicious source skill from smuggling links to
    arbitrary host files (e.g. ``/etc/passwd``) into harness skill folders.
    """
    root = Path(root)
    if root.is_symlink() or not root.is_dir():
        return
    root_resolved = root.resolve()
    for rel, kind, data in _iter_tree_entries(root):
        if kind != "L":
            continue
        link_path = root / rel
        raw_target = str(data) if data else ""
        if not raw_target:
            raise ValueError(
                f"Refusing symlink with unreadable target: {link_path}"
            )
        if os.path.isabs(raw_target):
            raise ValueError(
                f"Refusing absolute symlink '{rel}' -> '{raw_target}' in skill "
                f"{root}: only relative symlinks that resolve inside the skill "
                "directory are allowed."
            )
        try:
            resolved = (link_path.parent / raw_target).resolve()
        except (OSError, RuntimeError) as exc:
            raise ValueError(
                f"Refusing unresolvable symlink '{rel}' -> '{raw_target}' in "
                f"skill {root}: {exc}"
            ) from exc
        try:
            resolved.relative_to(root_resolved)
        except ValueError:
            raise ValueError(
                f"Refusing symlink '{rel}' -> '{raw_target}' in skill {root}: "
                f"target resolves outside the skill directory ({resolved})."
            ) from None
        if resolved == root_resolved:
            raise ValueError(
                f"Refusing symlink '{rel}' -> '{raw_target}' in skill {root}: "
                "target must resolve strictly inside the skill directory."
            )


def tree_hash(root: Path) -> str:
    """Deterministic SHA-256 hash of a skill tree (artifacts ignored)."""
    root = Path(root)
    if root.is_symlink() or not root.is_dir():
        return ""
    _validate_skill_symlinks(root)
    digest = hashlib.sha256()
    for rel, kind, data in _iter_tree_entries(root):
        digest.update(kind.encode("ascii"))
        digest.update(b"\0")
        digest.update(rel.encode("utf-8", "surrogateescape"))
        digest.update(b"\0")
        if kind == "L":
            digest.update(str(data).encode("utf-8", "surrogateescape"))
        elif kind == "F":
            assert isinstance(data, Path)
            try:
                with data.open("rb") as fh:
                    while True:
                        chunk = fh.read(65536)
                        if not chunk:
                            break
                        digest.update(chunk)
            except OSError as exc:
                digest.update(f"<unreadable:{exc.errno}>".encode("ascii"))
        digest.update(b"\0")
    return digest.hexdigest()


skill_tree_hash = tree_hash
compute_tree_hash = tree_hash


def trees_equal(src: Path, dst: Path) -> bool:
    if dst.is_symlink() or not dst.is_dir():
        return False
    if src.is_symlink() or not src.is_dir():
        return False
    _validate_skill_symlinks(src)
    return tree_hash(src) == tree_hash(dst)


def sync_skill(src: Path, dst: Path, *, dry_run: bool = False) -> str:
    """Mirror one skill folder into a target directory.

    Returns one of: created, updated, up-to-date (or would-create /
    would-update when dry_run is set).
    """
    _validate_skill_symlinks(src)
    if _exists_any(dst) and trees_equal(src, dst):
        return "up-to-date"

    exists = _exists_any(dst)
    if dry_run:
        return "would-update" if exists else "would-create"

    action = "updated" if exists else "created"
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(
        tempfile.mkdtemp(prefix=f".{dst.name}.tmp-", dir=str(dst.parent))
    )
    backup: Path | None = None
    try:
        shutil.copytree(
            src,
            tmp_dir,
            dirs_exist_ok=True,
            symlinks=True,
            ignore=_COPY_IGNORE,
        )
        if _exists_any(dst):
            backup = Path(
                tempfile.mkdtemp(prefix=f".{dst.name}.bak-", dir=str(dst.parent))
            )
            backup.rmdir()
            dst.rename(backup)
        tmp_dir.rename(dst)
    except Exception:
        if backup is not None and _exists_any(backup) and not _exists_any(dst):
            try:
                backup.rename(dst)
            except OSError:
                pass
        if _exists_any(tmp_dir):
            _remove_path(tmp_dir)
        raise
    if backup is not None and _exists_any(backup):
        _remove_path(backup)
    return action


def _skill_record(hash_value: str, source_value: str) -> dict[str, str]:
    record: dict[str, str] = {"hash": hash_value}
    if source_value:
        record["source"] = source_value
    return record


def run_sync(
    skills: list[Path],
    harnesses: list[Harness],
    *,
    manifest: dict[str, object] | None = None,
    home: Path | None = None,
    manifest_file: Path | None = None,
    force: bool = False,
    dry_run: bool = False,
    prune: bool = False,
    source: Path | None = None,
) -> list[SyncOutcome]:
    base_home = home if home is not None else Path.home()
    mpath = manifest_path(base_home, manifest_file)
    manifest_obj = (
        manifest if manifest is not None else load_manifest(mpath)
    )
    manifest_dirty = False
    outcomes: list[SyncOutcome] = []
    source_names = {skill.name for skill in skills}
    if source is not None:
        source_resolved: Path | None = Path(source).resolve()
    elif skills:
        source_resolved = skills[0].parent.resolve()
    else:
        source_resolved = None
    source_str = str(source_resolved) if source_resolved is not None else ""

    for harness in harnesses:
        bucket = _manifest_harness_bucket(manifest_obj, harness.key, create=True)
        assert bucket is not None
        if source_str and not dry_run and bucket.get("source") != source_str:
            bucket["source"] = source_str
            manifest_dirty = True
        skill_records = bucket["skills"]
        assert isinstance(skill_records, dict)

        if prune:
            for name in sorted(
                n for n in list(skill_records.keys()) if isinstance(n, str)
            ):
                if name in source_names:
                    continue
                dst = harness.skills_dir / name
                record = skill_records.get(name)
                recorded_hash = _manifest_skill_hash(
                    manifest_obj, harness.key, name
                )
                recorded_source = (
                    record.get("source") if isinstance(record, dict) else None
                )
                source_mismatch = bool(
                    recorded_source
                    and source_str
                    and recorded_source != source_str
                )
                try:
                    if source_mismatch and not force:
                        outcomes.append(
                            SyncOutcome(
                                harness.key,
                                name,
                                "conflict",
                                dst,
                                "tracked skill came from a different source "
                                f"({recorded_source}); use --force to prune anyway",
                            )
                        )
                        continue
                    if _exists_any(dst):
                        dst_hash = tree_hash(dst)
                        if not force and (
                            not recorded_hash
                            or not dst_hash
                            or dst_hash != recorded_hash
                        ):
                            outcomes.append(
                                SyncOutcome(
                                    harness.key,
                                    name,
                                    "conflict",
                                    dst,
                                    "local modifications detected; "
                                    "use --force to prune anyway",
                                )
                            )
                            continue
                        if dry_run:
                            outcomes.append(
                                SyncOutcome(
                                    harness.key, name, "would-remove", dst
                                )
                            )
                        else:
                            _remove_path(dst)
                            outcomes.append(
                                SyncOutcome(harness.key, name, "removed", dst)
                            )
                    if not dry_run:
                        skill_records.pop(name, None)
                        manifest_dirty = True
                except Exception as exc:
                    outcomes.append(
                        SyncOutcome(
                            harness.key, name, "failed", dst, str(exc)
                        )
                    )

        for skill in skills:
            dst = harness.skills_dir / skill.name
            recorded = _manifest_skill_hash(manifest_obj, harness.key, skill.name)
            try:
                src_hash = tree_hash(skill)
                if _exists_any(dst) and trees_equal(skill, dst):
                    outcomes.append(
                        SyncOutcome(harness.key, skill.name, "up-to-date", dst)
                    )
                    if not dry_run:
                        new_record = _skill_record(src_hash, source_str)
                        if skill_records.get(skill.name) != new_record:
                            skill_records[skill.name] = new_record
                            manifest_dirty = True
                    continue

                dst_exists = _exists_any(dst)
                dst_hash = tree_hash(dst) if dst_exists else ""
                if (
                    dst_exists
                    and recorded
                    and dst_hash
                    and dst_hash != recorded
                    and dst_hash != src_hash
                    and not force
                ):
                    outcomes.append(
                        SyncOutcome(harness.key, skill.name, "conflict", dst)
                    )
                    continue

                action = sync_skill(skill, dst, dry_run=dry_run)
                outcomes.append(
                    SyncOutcome(harness.key, skill.name, action, dst)
                )
                if not dry_run and action in ("created", "updated", "up-to-date"):
                    skill_records[skill.name] = _skill_record(
                        src_hash, source_str
                    )
                    manifest_dirty = True
            except Exception as exc:
                outcomes.append(
                    SyncOutcome(harness.key, skill.name, "failed", dst, str(exc))
                )

    if manifest_dirty and not dry_run:
        try:
            save_manifest(mpath, manifest_obj)
        except OSError as exc:
            outcomes.append(
                SyncOutcome(
                    "manifest", "manifest", "failed", mpath, str(exc)
                )
            )
    return outcomes


# ---------------------------------------------------------------------------
# Styling & Text Layout Helpers
# ---------------------------------------------------------------------------

def _supports_unicode() -> bool:
    encoding = getattr(sys.stdout, "encoding", None) or "utf-8"
    try:
        "╭─│╮╰╯╔═║╗╚╝✓❯●◆…↑↓✗".encode(encoding)
        return True
    except (UnicodeEncodeError, LookupError):
        return False


_UNICODE = _supports_unicode()
_COLOR = bool(
    sys.stdout.isatty()
    and not os.environ.get("NO_COLOR")
    and os.environ.get("TERM", "") != "dumb"
)

if _UNICODE:
    _TL, _TR, _BL, _BR, _H, _V = "╭", "╮", "╰", "╯", "─", "│"
    _DTL, _DTR, _DBL, _DBR, _DH, _DV = "╔", "╗", "╚", "╝", "═", "║"
    _CHECK, _ARROW, _DOT, _DIAMOND, _ELLIPSIS = "✓", "❯", "●", "◆", "…"
    _UPDOWN, _CROSS = "↑↓", "✗"
else:
    _TL, _TR, _BL, _BR, _H, _V = "+", "+", "+", "+", "-", "|"
    _DTL, _DTR, _DBL, _DBR, _DH, _DV = "+", "+", "+", "+", "=", "|"
    _CHECK, _ARROW, _DOT, _DIAMOND, _ELLIPSIS = "x", ">", "*", "*", "..."
    _UPDOWN, _CROSS = "Up/Dn", "!"

_RESET = "\x1b[0m"


def _fg(color: int) -> str:
    return f"\x1b[38;5;{color}m" if _COLOR else ""


def _bg(color: int) -> str:
    return f"\x1b[48;5;{color}m" if _COLOR else ""


def _bold() -> str:
    return "\x1b[1m" if _COLOR else ""


S_BORDER = _fg(240)
S_BORDER_ACCENT = _fg(44)
S_ACCENT = _bold() + _fg(51)
S_TITLE = _bold() + _fg(255)
S_SUB = _fg(245)
S_LABEL = _bold() + _fg(245)
S_PATH = _fg(252)
S_GREEN = _fg(114)
S_GREEN_B = _bold() + _fg(114)
S_YELLOW = _bold() + _fg(221)
S_PINK = _bold() + _fg(213)
S_RED = _bold() + _fg(203)
S_WHITE_B = _bold() + _fg(255)
S_CURSOR_BASE = _bg(24) + _fg(255) + _bold()
S_KEYCAP = _bg(238) + _fg(255) + _bold()

Segment = tuple[str, str]
BoxRow = tuple[list[Segment], str]


def _paint(text: str, style: str = "") -> str:
    return f"{style}{text}{_RESET}" if (_COLOR and style and text) else text


def _char_width(ch: str) -> int:
    if unicodedata.combining(ch):
        return 0
    return 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1


def _display_width(text: str) -> int:
    return sum(_char_width(ch) for ch in text)


def _slice_width(text: str, max_width: int) -> tuple[str, int]:
    if max_width <= 0:
        return "", 0
    out: list[str] = []
    used = 0
    for ch in text:
        w = _char_width(ch)
        if used + w > max_width:
            break
        out.append(ch)
        used += w
    return "".join(out), used


def _truncate_end(text: str, width: int) -> str:
    if width <= 0:
        return ""
    if _display_width(text) <= width:
        return text
    ell_w = _display_width(_ELLIPSIS)
    if width <= ell_w:
        return _slice_width(text, width)[0]
    head, _ = _slice_width(text, width - ell_w)
    return head + _ELLIPSIS


def _truncate_start(text: str, width: int) -> str:
    if width <= 0:
        return ""
    if _display_width(text) <= width:
        return text
    ell_w = _display_width(_ELLIPSIS)
    if width <= ell_w:
        return _slice_width(text[::-1], width)[0][::-1]
    tail, _ = _slice_width(text[::-1], width - ell_w)
    return _ELLIPSIS + tail[::-1]


def _pad_right(text: str, width: int) -> str:
    clipped = _truncate_end(text, width)
    gap = max(0, width - _display_width(clipped))
    return clipped + " " * gap


def _segments_width(segments: list[Segment]) -> int:
    return sum(_display_width(text) for text, _ in segments)


def _render_segments(
    segments: list[Segment], width: int, base_style: str = ""
) -> str:
    if width <= 0:
        return ""
    parts: list[str] = []
    used = 0
    for text, style in segments:
        remaining = width - used
        if remaining <= 0:
            break
        chunk, chunk_w = _slice_width(text, remaining)
        if chunk:
            parts.append(_paint(chunk, base_style + style))
            used += chunk_w
    if used < width:
        parts.append(_paint(" " * (width - used), base_style))
    return "".join(parts)


def _pretty_path(path: Path, home: Path) -> str:
    try:
        rel = path.relative_to(home)
        return "~" if str(rel) == "." else f"~/{rel.as_posix()}"
    except ValueError:
        return str(path)


def _make_box(
    title: str,
    rows: list[BoxRow],
    width: int,
    *,
    double: bool = False,
    border_style: str = S_BORDER,
    title_style: str = S_ACCENT,
) -> list[str]:
    tl, tr, bl, br, h, v = (
        (_DTL, _DTR, _DBL, _DBR, _DH, _DV)
        if double
        else (_TL, _TR, _BL, _BR, _H, _V)
    )
    inner = max(0, width - 4)
    lines: list[str] = []
    if title and width >= 8:
        safe_title = _truncate_end(title, width - 6)
        fill = max(0, width - _display_width(safe_title) - 5)
        lines.append(
            _paint(f"{tl}{h} ", border_style)
            + _paint(safe_title, title_style)
            + _paint(f" {h * fill}{tr}", border_style)
        )
    else:
        lines.append(_paint(tl + h * max(0, width - 2) + tr, border_style))
    for segments, base_style in rows:
        lines.append(
            _paint(f"{v} ", border_style)
            + _render_segments(segments, inner, base_style)
            + _paint(f" {v}", border_style)
        )
    lines.append(_paint(bl + h * max(0, width - 2) + br, border_style))
    return lines


# ---------------------------------------------------------------------------
# Terminal Session & Input
# ---------------------------------------------------------------------------

class TerminalSession:
    """Raw terminal session with ANSI alternate screen and key decoding."""

    def __init__(self) -> None:
        self.fd: int | None = None
        self.saved_attrs = None
        self.windows_modes: list[tuple[int, int]] = []

    def __enter__(self) -> TerminalSession:
        if os.name == "nt":
            self._enable_windows_vt()
        else:
            import termios
            import tty

            self.fd = sys.stdin.fileno()
            self.saved_attrs = termios.tcgetattr(self.fd)
            tty.setraw(self.fd)
        sys.stdout.write("\x1b[?1049h\x1b[?25l")
        sys.stdout.flush()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        try:
            sys.stdout.write("\x1b[0m\x1b[?25h\x1b[?1049l")
            sys.stdout.flush()
        finally:
            if os.name != "nt" and self.fd is not None and self.saved_attrs:
                import termios

                termios.tcsetattr(self.fd, termios.TCSADRAIN, self.saved_attrs)
            elif os.name == "nt":
                self._restore_windows_vt()

    def _enable_windows_vt(self) -> None:
        try:
            import ctypes

            kernel32 = ctypes.windll.kernel32
            for handle_id in (-11, -12):
                handle = kernel32.GetStdHandle(handle_id)
                mode = ctypes.c_ulong()
                if kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
                    self.windows_modes.append((handle, mode.value))
                    kernel32.SetConsoleMode(handle, mode.value | 0x0004)
        except Exception:
            pass

    def _restore_windows_vt(self) -> None:
        try:
            import ctypes

            kernel32 = ctypes.windll.kernel32
            for handle, mode in self.windows_modes:
                kernel32.SetConsoleMode(handle, mode)
        except Exception:
            pass

    def read_key(self) -> str:
        if os.name == "nt":
            return self._read_key_windows()
        return self._read_key_posix()

    def _read_key_posix(self) -> str:
        import select

        assert self.fd is not None
        keymap = {
            b"\r": "enter",
            b"\n": "enter",
            b" ": "space",
            b"q": "quit",
            b"Q": "quit",
            b"k": "up",
            b"K": "up",
            b"j": "down",
            b"J": "down",
            b"a": "all",
            b"A": "all",
            b"n": "none",
            b"N": "none",
            b"\x03": "quit",
        }
        while True:
            data = os.read(self.fd, 1)
            if not data:
                return "eof"
            if data == b"\x1b":
                seq = data
                while len(seq) < 8:
                    ready, _, _ = select.select([self.fd], [], [], 0.03)
                    if not ready:
                        break
                    seq += os.read(self.fd, 1)
                    if seq[-1:] and seq[-1] >= 0x40 and len(seq) >= 3:
                        break
                if seq in (b"\x1b[A", b"\x1bOA"):
                    return "up"
                if seq in (b"\x1b[B", b"\x1bOB"):
                    return "down"
                if seq == b"\x1b":
                    return "escape"
                continue
            if data in keymap:
                return keymap[data]

    def _read_key_windows(self) -> str:
        import msvcrt

        keymap = {
            "\r": "enter",
            "\n": "enter",
            " ": "space",
            "q": "quit",
            "Q": "quit",
            "k": "up",
            "K": "up",
            "j": "down",
            "J": "down",
            "a": "all",
            "A": "all",
            "n": "none",
            "N": "none",
            "\x03": "quit",
        }
        while True:
            ch = msvcrt.getwch()
            if ch in ("\x00", "\xe0"):
                second = msvcrt.getwch()
                if second == "H":
                    return "up"
                if second == "P":
                    return "down"
                continue
            if ch in keymap:
                return keymap[ch]


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------

def _build_header(outer_w: int, inner: int, compact_h: bool) -> list[str]:
    rows: list[BoxRow] = [
        (
            [
                (f" {_DIAMOND} ", S_ACCENT),
                ("CROSS-HARNESS", S_ACCENT),
                (" SKILL SYNC", S_TITLE),
            ],
            "",
        )
    ]
    if not compact_h and inner >= 24:
        sub = _truncate_end(
            "Sync skills into Claude Code, Codex, Antigravity, and Cursor",
            max(0, inner - 3),
        )
        rows.append(([("   " + sub, S_SUB)], ""))
    return _make_box(
        "",
        rows,
        outer_w,
        double=True,
        border_style=S_BORDER_ACCENT,
    )


def _build_source(
    source: Path, home: Path, skills: list[Path], outer_w: int, inner: int
) -> list[str]:
    label_w = 10
    folder_val = _truncate_start(
        _pretty_path(source, home), max(0, inner - label_w)
    )
    rows: list[BoxRow] = [
        ([(_pad_right(" Folder", label_w), S_LABEL), (folder_val, S_PATH)], "")
    ]
    found_text = f"{len(skills)} found"
    avail = max(0, inner - label_w - _display_width(found_text) - 2)
    if skills:
        chips = _truncate_end(
            "  ".join(f"{_DOT} {skill.name}" for skill in skills), avail
        )
        skill_segs: list[Segment] = [
            (_pad_right(" Skills", label_w), S_LABEL),
            (found_text, S_GREEN_B),
        ]
        if avail >= 6:
            skill_segs.extend([("  ", ""), (chips, S_PINK)])
    else:
        skill_segs = [
            (_pad_right(" Skills", label_w), S_LABEL),
            (found_text, S_GREEN_B),
        ]
        if avail >= 10:
            skill_segs.extend(
                [("  ", ""), (_truncate_end("(none with SKILL.md)", avail), S_SUB)]
            )
    rows.append((skill_segs, ""))
    return _make_box("SOURCE", rows, outer_w)


def _build_destinations(
    harnesses: list[Harness],
    home: Path,
    selected: list[bool],
    cursor: int,
    outer_w: int,
    inner: int,
) -> list[str]:
    stacked = outer_w < 64
    label_w = 13
    status_w = 8
    rows: list[BoxRow] = []

    for index, harness in enumerate(harnesses):
        is_cursor = index == cursor
        base = S_CURSOR_BASE if is_cursor else ""
        exists = _exists_any(harness.skills_dir)
        prefix = f" {_ARROW} " if is_cursor else "   "
        checkbox = f"[{_CHECK}]" if selected[index] else "[ ]"
        status_text = "EXISTS" if exists else "NEW"
        status = _pad_right(f"{_DOT} {status_text}", status_w)
        status_style = S_GREEN if exists else S_YELLOW
        pretty = _pretty_path(harness.skills_dir, home)

        if stacked:
            name_w = max(0, inner - 3 - 3 - 2 - 2 - status_w)
            line1: list[Segment] = [
                (prefix, S_ACCENT if is_cursor else ""),
                (checkbox, S_GREEN_B if selected[index] else S_SUB),
                ("  ", ""),
                (_pad_right(harness.label, name_w), S_WHITE_B),
                ("  ", ""),
                (status, status_style),
            ]
            line2_indent = "        "
            line2_path = _truncate_start(pretty, max(0, inner - len(line2_indent)))
            line2: list[Segment] = [(line2_indent + line2_path, S_SUB)]
            rows.append((line1, base))
            rows.append((line2, base))
        else:
            fixed_w = 3 + 3 + 2 + label_w + 1 + 2 + status_w
            path_w = max(0, inner - fixed_w)
            path_text = _pad_right(_truncate_start(pretty, path_w), path_w)
            segs: list[Segment] = [
                (prefix, S_ACCENT if is_cursor else ""),
                (checkbox, S_GREEN_B if selected[index] else S_SUB),
                ("  ", ""),
                (_pad_right(harness.label, label_w), S_WHITE_B),
                (" ", ""),
                (path_text, S_SUB),
                ("  ", ""),
                (status, status_style),
            ]
            rows.append((segs, base))

    return _make_box("DESTINATIONS", rows, outer_w)


def _build_summary(
    harnesses: list[Harness],
    skills: list[Path],
    selected: list[bool],
    message: str,
    outer_w: int,
    inner: int,
) -> list[str]:
    selected_count = sum(selected)
    skill_label = "skill" if len(skills) == 1 else "skills"
    left_segs: list[Segment] = [
        (" Selected ", S_SUB),
        (str(selected_count), S_ACCENT),
        (f"/{len(harnesses)}", S_SUB),
        (f"  {_V}  ", S_BORDER),
        (str(len(skills)), S_PINK),
        (f" {skill_label}", S_SUB),
    ]
    left_w = _segments_width(left_segs)
    right_text = message or "Press Enter to sync"
    right_style = S_YELLOW if message else S_GREEN_B
    avail_right = inner - left_w - 2

    if avail_right >= 8:
        clipped_right = _truncate_end(right_text, avail_right)
        gap = max(1, inner - left_w - _display_width(clipped_right))
        segs = left_segs + [(" " * gap, ""), (clipped_right, right_style)]
    elif message:
        segs = [(" " + _truncate_end(message, max(0, inner - 1)), S_YELLOW)]
    else:
        segs = left_segs

    return _make_box("SUMMARY", [(segs, "")], outer_w)


def _build_footer(outer_w: int) -> str:
    if outer_w >= 68:
        items = [
            (_UPDOWN, "Move"),
            ("Space", "Toggle"),
            ("A", "All"),
            ("N", "None"),
            ("Enter", "Sync"),
            ("Q", "Quit"),
        ]
        segs: list[Segment] = []
        for idx, (key, label) in enumerate(items):
            if idx:
                segs.append(("  ", ""))
            segs.append((f" {key} ", S_KEYCAP))
            segs.append((f" {label}", S_SUB))
    else:
        items = [
            (_UPDOWN, "Move"),
            ("Space", "Toggle"),
            ("A/N", "All/None"),
            ("Enter", "Sync"),
            ("Q", "Quit"),
        ]
        segs = []
        for idx, (key, label) in enumerate(items):
            if idx:
                segs.append(("  ", ""))
            segs.append((key, S_ACCENT))
            segs.append((f" {label}", S_SUB))

    footer_w = _segments_width(segs)
    pad_left = max(0, (outer_w - footer_w) // 2)
    return _render_segments(
        ([(" " * pad_left, "")] if pad_left else []) + segs,
        outer_w,
    )


def render(
    source: Path,
    home: Path,
    harnesses: list[Harness],
    skills: list[Path],
    selected: list[bool],
    cursor: int,
    message: str,
) -> None:
    term_w, term_h = shutil.get_terminal_size((80, 24))
    outer_w = min(92, max(28, term_w - 2))
    inner = max(0, outer_w - 4)
    col = max(1, (term_w - outer_w) // 2 + 1)
    compact_h = term_h < 22

    header = _build_header(outer_w, inner, compact_h)
    source_box = _build_source(source, home, skills, outer_w, inner)
    dest_box = _build_destinations(
        harnesses, home, selected, cursor, outer_w, inner
    )
    summary_box = _build_summary(
        harnesses, skills, selected, message, outer_w, inner
    )
    footer_line = _build_footer(outer_w)

    blocks = [header, source_box, dest_box, summary_box, [footer_line]]
    lines: list[str] = []
    use_gaps = not compact_h and (
        sum(len(b) for b in blocks) + len(blocks) - 1 <= term_h
    )
    for idx, block in enumerate(blocks):
        if idx and use_gaps:
            lines.append("")
        lines.extend(block)

    buf: list[str] = []
    visible = lines[: max(1, term_h)]
    for row_idx, line in enumerate(visible, start=1):
        buf.append(f"\x1b[{row_idx};1H\x1b[K\x1b[{row_idx};{col}H{line}")
    if len(visible) < term_h:
        buf.append(f"\x1b[{len(visible) + 1};1H\x1b[J")
    sys.stdout.write("".join(buf))
    sys.stdout.flush()


# ---------------------------------------------------------------------------
# App Loop & CLI
# ---------------------------------------------------------------------------

def initial_selection(harnesses: list[Harness]) -> list[bool]:
    """Pre-select harnesses whose root directory already exists.

    If none of the harness roots exist yet, select default core harnesses
    (keeping opt-in harnesses like cursor deselected unless installed).
    """
    roots_exist = [
        _exists_any(harness.skills_dir.parent) for harness in harnesses
    ]
    if any(roots_exist):
        return roots_exist
    return [harness.key != "cursor" for harness in harnesses]


_initial_selection = initial_selection


def run_tui(
    source: Path,
    home: Path,
    harnesses: list[Harness],
    skills: list[Path],
) -> list[Harness] | None:
    if not harnesses:
        return None
    selected = initial_selection(harnesses)
    cursor = 0
    message = ""
    with TerminalSession() as terminal:
        while True:
            render(source, home, harnesses, skills, selected, cursor, message)
            key = terminal.read_key()
            message = ""
            if key in ("quit", "escape", "eof"):
                return None
            if key == "up":
                cursor = (cursor - 1) % len(harnesses)
            elif key == "down":
                cursor = (cursor + 1) % len(harnesses)
            elif key == "space":
                selected[cursor] = not selected[cursor]
            elif key == "all":
                selected = [True] * len(harnesses)
            elif key == "none":
                selected = [False] * len(harnesses)
            elif key == "enter":
                chosen = [
                    harness
                    for harness, is_selected in zip(harnesses, selected)
                    if is_selected
                ]
                if not chosen:
                    message = "Select at least one harness folder."
                    continue
                if not skills:
                    message = "No skill folders with SKILL.md found."
                    continue
                return chosen


def _mcp_state_file(
    home: Path, override: Path | str | None = None
) -> Path:
    if override is not None and str(override).strip():
        return Path(override).expanduser()
    raw = os.environ.get("OPENCODE_MCP_STATE_FILE", "").strip()
    if raw:
        return Path(raw).expanduser()
    xdg = os.environ.get("XDG_STATE_HOME", "").strip()
    base = Path(xdg).expanduser() if xdg else home / ".local" / "state"
    return base / "opencode" / "mcp-server.json"


def _mcp_proxy_path() -> Path:
    here = Path(__file__).resolve().parent
    for candidate in (
        here.parent / "plugins" / "opencode-mcp" / "bin" / "mcp-stdio.js",
        here / "plugins" / "opencode-mcp" / "bin" / "mcp-stdio.js",
    ):
        if candidate.is_file():
            return candidate
    return here.parent / "plugins" / "opencode-mcp" / "bin" / "mcp-stdio.js"


def _mcp_values(
    home: Path, state_file_override: Path | str | None = None
) -> dict[str, str]:
    """Return live url/token/port from mcp-server.json (or env), else placeholders."""
    state_file = _mcp_state_file(home, state_file_override)
    url = ""
    token = ""
    port = ""
    source = "placeholder (start `opencode service` for live values)"
    data = None
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = None
    if isinstance(data, dict):
        if isinstance(data.get("url"), str):
            url = data["url"]
        if isinstance(data.get("token"), str):
            token = data["token"]
        if isinstance(data.get("port"), (int, str)):
            port = str(data["port"])
        if url or token:
            source = f"live values from {state_file}"
    env_url = os.environ.get("OPENCODE_MCP_URL", "").strip()
    env_token = os.environ.get("OPENCODE_MCP_TOKEN", "").strip()
    if env_url and env_token:
        url, token = env_url, env_token
        source = "live values from OPENCODE_MCP_URL / OPENCODE_MCP_TOKEN"
    if not port and url:
        # best-effort parse host:port from url
        try:
            parsed = urlsplit(url)
            if parsed.port:
                port = str(parsed.port)
        except ValueError:
            pass
    if not url:
        url = "http://127.0.0.1:<port>/mcp"
    if not token:
        token = "<token>"
    if not port:
        port = "<port>"
    return {
        "url": url,
        "token": token,
        "port": port,
        "state_file": str(state_file),
        "proxy": str(_mcp_proxy_path()),
        "source": source,
    }


def print_mcp_config(
    home: Path, state_file: Path | str | None = None
) -> int:
    vals = _mcp_values(home, state_file)
    url = vals["url"]
    token = vals["token"]
    state_file = vals["state_file"]
    proxy = vals["proxy"]
    auth = f"Bearer {token}"

    def j(obj: object) -> str:
        return json.dumps(obj, indent=2, ensure_ascii=False)

    antigravity_http = j(
        {
            "mcpServers": {
                "opencode": {
                    "serverUrl": url,
                    "headers": {"Authorization": auth},
                }
            }
        }
    )
    antigravity_stdio = j(
        {
            "mcpServers": {
                "opencode": {
                    "command": "node",
                    "args": [proxy],
                    "env": {"OPENCODE_MCP_STATE_FILE": state_file},
                }
            }
        }
    )
    claude_http = j(
        {
            "mcpServers": {
                "opencode": {
                    "type": "http",
                    "url": url,
                    "headers": {"Authorization": auth},
                }
            }
        }
    )
    claude_stdio = j(
        {
            "mcpServers": {
                "opencode": {
                    "type": "stdio",
                    "command": "node",
                    "args": [proxy],
                    "env": {"OPENCODE_MCP_STATE_FILE": state_file},
                }
            }
        }
    )
    cursor_http = claude_http
    cursor_stdio = j(
        {
            "mcpServers": {
                "opencode": {
                    "command": "node",
                    "args": [proxy],
                    "env": {"OPENCODE_MCP_STATE_FILE": state_file},
                }
            }
        }
    )

    lines: list[str] = []
    lines.append("OpenCode MCP server — client registration snippets")
    lines.append(f"Values: {vals['source']}")
    lines.append(f"  endpoint: {url}")
    lines.append(f"  state:    {state_file}")
    lines.append(f"  proxy:    {proxy}")
    lines.append("")
    lines.append("WARNING: NEVER add the opencode MCP server to ~/.config/opencode/opencode.jsonc.")
    lines.append("OpenCode must not load its own MCP server (self-recursion). Register it only")
    lines.append("in the external harness configs below (Antigravity, Claude Code, Codex, Cursor).")
    lines.append("")
    lines.append("Note: Streamable HTTP uses the local port/token; if it is unavailable or")
    lines.append("rejected, use the stdio proxy entry, which auto-discovers the state file and")
    lines.append("reconnects transparently if the OpenCode service restarts. Never commit tokens.")
    lines.append("")
    lines.append("## Antigravity — ~/.gemini/config/mcp_config.json")
    lines.append("Streamable HTTP (serverUrl):")
    lines.append(antigravity_http)
    lines.append("Stdio proxy:")
    lines.append(antigravity_stdio)
    lines.append("")
    lines.append("## Claude Code — ~/.claude.json or project .mcp.json / `claude mcp add`")
    lines.append("Streamable HTTP:")
    lines.append(claude_http)
    lines.append("CLI (Streamable HTTP):")
    lines.append(f'  claude mcp add --transport http opencode "{url}" --header "Authorization: {auth}"')
    lines.append("Stdio proxy:")
    lines.append(claude_stdio)
    lines.append("CLI (stdio):")
    lines.append(
        f'  claude mcp add opencode --env OPENCODE_MCP_STATE_FILE="{state_file}" -- node "{proxy}"'
    )
    lines.append("")
    lines.append("## Codex — ~/.codex/config.toml")
    lines.append("Streamable HTTP:")
    lines.append("[mcp_servers.opencode]")
    lines.append(f'url = "{url}"')
    lines.append('bearer_token_env_var = "OPENCODE_MCP_TOKEN"')
    lines.append("")
    lines.append("Stdio proxy:")
    lines.append("[mcp_servers.opencode]")
    lines.append('command = "node"')
    lines.append(f'args = ["{proxy}"]')
    lines.append(f'env = {{ OPENCODE_MCP_STATE_FILE = "{state_file}" }}')
    lines.append("")
    lines.append("## Cursor — ~/.cursor/mcp.json")
    lines.append("Streamable HTTP:")
    lines.append(cursor_http)
    lines.append("Stdio proxy:")
    lines.append(cursor_stdio)
    lines.append("")
    lines.append("Reminder: do NOT register this server in ~/.config/opencode/opencode.jsonc.")
    print("\n".join(lines))
    return 0


# ---------------------------------------------------------------------------
# MCP Config Sync (Safe Merge — Preserves Other Servers & Comments)
# ---------------------------------------------------------------------------

def _assert_not_opencode_config(path: Path) -> None:
    candidates = [path]
    try:
        resolved = path.resolve()
    except (OSError, RuntimeError):
        resolved = None
    if resolved is not None:
        candidates.append(resolved)
    for candidate in candidates:
        name = candidate.name.lower()
        if name in ("opencode.json", "opencode.jsonc"):
            raise ValueError(
                f"Refusing to write opencode MCP into {path} "
                f"(resolves to {candidate}; self-recursion guard)."
            )


def _atomic_write_text(path: Path, text: str) -> None:
    target = path.resolve() if path.is_symlink() else path
    target.parent.mkdir(parents=True, exist_ok=True)
    mode = None
    if target.exists():
        try:
            mode = target.stat().st_mode & 0o777
        except OSError:
            mode = None
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target.name}.tmp-", dir=str(target.parent)
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
        if mode is not None:
            try:
                os.chmod(tmp_path, mode)
            except OSError:
                pass
        os.replace(tmp_path, target)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _mcp_entry_for_harness(
    harness_key: str, vals: dict[str, str], transport: str = "stdio"
) -> dict[str, object]:
    if transport == "http":
        url = vals["url"]
        token = vals["token"]
        if url.startswith("http://127.0.0.1:<port>") or token == "<token>":
            raise ValueError(
                "Live MCP server url/token unavailable in state file. "
                "Start `opencode service` or use `--mcp-transport stdio`."
            )
        auth = f"Bearer {token}"
        if harness_key == "antigravity":
            return {"serverUrl": url, "headers": {"Authorization": auth}}
        if harness_key == "claude":
            return {"type": "http", "url": url, "headers": {"Authorization": auth}}
        if harness_key == "codex":
            return {"url": url, "bearer_token_env_var": "OPENCODE_MCP_TOKEN"}
        return {"type": "http", "url": url, "headers": {"Authorization": auth}}

    # Default: durable stdio proxy (auto-discovers state file & reconnects on restart)
    base: dict[str, object] = {
        "command": "node",
        "args": [vals["proxy"]],
        "env": {"OPENCODE_MCP_STATE_FILE": vals["state_file"]},
    }
    if harness_key == "claude":
        return {"type": "stdio", **base}
    return base


def _toml_str(value: str) -> str:
    escaped = (
        value.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\n", "\\n")
        .replace("\r", "\\r")
        .replace("\t", "\\t")
    )
    return f'"{escaped}"'


def _render_toml_mcp_block(server_name: str, entry: dict[str, object]) -> str:
    lines = [f"[mcp_servers.{server_name}]"]
    for key, val in entry.items():
        if isinstance(val, str):
            lines.append(f"{key} = {_toml_str(val)}")
        elif isinstance(val, list):
            items = ", ".join(_toml_str(str(v)) for v in val)
            lines.append(f"{key} = [{items}]")
        elif isinstance(val, dict):
            pairs = ", ".join(
                f"{k} = {_toml_str(str(v))}" for k, v in val.items()
            )
            lines.append(f"{key} = {{ {pairs} }}")
        elif isinstance(val, bool):
            lines.append(f"{key} = {'true' if val else 'false'}")
        elif isinstance(val, (int, float)):
            lines.append(f"{key} = {val}")
    return "\n".join(lines) + "\n"


LOCK_FILENAME = ".opencode-sync.lock"
LOCK_TIMEOUT_SECONDS = 5.0
LOCK_STALE_SECONDS = 30.0


def _locks_dir(home: Path | None = None) -> Path:
    """Return the state-directory directory that holds advisory lock files."""
    base_home = home if home is not None else Path.home()
    xdg = os.environ.get("XDG_STATE_HOME", "").strip()
    base = Path(xdg).expanduser() if xdg else base_home / ".local" / "state"
    return base / "opencode" / "locks"


def lock_path_for(target: Path, home: Path | None = None) -> Path:
    key = hashlib.sha256(
        str(Path(target).resolve()).encode("utf-8", "surrogateescape")
    ).hexdigest()[:16]
    return _locks_dir(home) / f"{key}.lock"


def _try_lock_fd(fd: int) -> bool:
    """Attempt a non-blocking exclusive kernel lock on ``fd``."""
    if os.name == "nt":
        import msvcrt

        try:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            return False
    import fcntl

    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except (BlockingIOError, InterruptedError):
        return False
    except OSError as exc:
        if exc.errno in (11, 35):  # EAGAIN / EWOULDBLOCK (some platforms)
            return False
        raise


def _unlock_fd(fd: int) -> None:
    try:
        if os.name == "nt":
            import msvcrt

            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(fd, fcntl.LOCK_UN)
    except OSError:
        pass


@contextlib.contextmanager
def file_lock(
    target: Path,
    *,
    timeout: float = LOCK_TIMEOUT_SECONDS,
    stale_after: float = LOCK_STALE_SECONDS,
    home: Path | None = None,
):
    """Kernel advisory lock protecting config read-modify-write cycles.

    Lock files live in ``$XDG_STATE_HOME/opencode/locks`` (never next to the
    target config or in ``$HOME``) and are held with ``flock`` / ``msvcrt``
    locks, which the OS releases automatically if the holder dies. We never
    unlink a lock file, so an active process's lock can never be deleted.
    """
    del stale_after  # Kernel locks are released automatically on process exit.
    lock_path = lock_path_for(target, home)
    lock_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    deadline = time.monotonic() + timeout
    acquired = False
    try:
        try:
            if os.fstat(fd).st_size == 0:
                os.lseek(fd, 0, os.SEEK_SET)
                os.write(fd, b"\0")
        except OSError:
            pass
        while True:
            if _try_lock_fd(fd):
                acquired = True
                break
            if time.monotonic() >= deadline:
                raise TimeoutError(
                    f"Timed out waiting for config lock {lock_path}"
                )
            time.sleep(0.05)
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            os.ftruncate(fd, 0)
            os.write(fd, f"{os.getpid()}\n".encode("ascii"))
        except OSError:
            pass
        yield lock_path
    finally:
        if acquired:
            _unlock_fd(fd)
        try:
            os.close(fd)
        except OSError:
            pass


_file_lock = file_lock


def _dry_action(action: str) -> str:
    if action == "updated":
        return "would-update"
    if action == "created":
        return "would-create"
    return action


def _merge_json_text(
    path: Path,
    existing_text: str,
    existed: bool,
    server_name: str,
    entry: dict[str, object],
) -> tuple[str, str]:
    if existed and existing_text.strip():
        raw = existing_text.lstrip("\ufeff")
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ValueError(
                f"{path} is not valid JSON ({exc.msg} at line {exc.lineno}, "
                f"column {exc.colno}). If it contains comments or trailing "
                "commas (JSONC), remove them or register the server manually; "
                "refusing to rewrite to avoid corrupting the file."
            ) from exc
        if not isinstance(data, dict):
            raise ValueError(f"{path} must contain a JSON object at top level.")
    else:
        data = {}

    servers = data.get("mcpServers")
    if servers is None:
        servers = {}
        data["mcpServers"] = servers
    elif not isinstance(servers, dict):
        raise ValueError(f"{path}: 'mcpServers' must be a JSON object.")

    had_key = server_name in servers
    if had_key and servers[server_name] == entry:
        return "up-to-date", existing_text

    servers[server_name] = entry
    rendered = (
        json.dumps(data, indent=2, ensure_ascii=False, sort_keys=False) + "\n"
    )
    return ("updated" if (existed and had_key) else "created"), rendered


def sync_mcp_json(
    path: Path,
    server_name: str,
    entry: dict[str, object],
    dry_run: bool = False,
) -> str:
    """Safely merge mcpServers.<server_name> into a JSON config file."""
    _assert_not_opencode_config(path)
    target = path.resolve() if path.is_symlink() else path
    if dry_run:
        existed = target.is_file()
        existing_text = target.read_text(encoding="utf-8") if existed else ""
        action, _ = _merge_json_text(
            path, existing_text, existed, server_name, entry
        )
        return _dry_action(action)

    with file_lock(target):
        existed = target.is_file()
        existing_text = target.read_text(encoding="utf-8") if existed else ""
        action, rendered = _merge_json_text(
            path, existing_text, existed, server_name, entry
        )
        if action == "up-to-date":
            return "up-to-date"
        _atomic_write_text(path, rendered)
    return action


def _split_toml_dotted_key(text: str) -> list[str] | None:
    s = text.strip()
    if not s:
        return None
    parts: list[str] = []
    buf: list[str] = []
    quote: str | None = None
    i = 0
    while i < len(s):
        ch = s[i]
        if quote:
            if quote == '"' and ch == "\\":
                if i + 1 >= len(s):
                    return None
                buf.append(s[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = None
                i += 1
                continue
            buf.append(ch)
            i += 1
            continue
        if ch in ('"', "'"):
            quote = ch
            i += 1
            continue
        if ch == ".":
            key = "".join(buf).strip()
            if not key:
                return None
            parts.append(key)
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    if quote:
        return None
    key = "".join(buf).strip()
    if not key:
        return None
    parts.append(key)
    return parts


def _split_toml_header(line: str) -> list[str] | None:
    """Parse a TOML table header into key parts, honoring quoted keys."""
    s = line.strip()
    if not s.startswith("["):
        return None
    is_array = s.startswith("[[")
    open_len = 2 if is_array else 1
    quote: str | None = None
    i = open_len
    content: str | None = None
    rest = ""
    while i < len(s):
        ch = s[i]
        if quote:
            if quote == '"' and ch == "\\":
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch in ('"', "'"):
            quote = ch
            i += 1
            continue
        if ch == "]":
            if is_array:
                if s[i : i + 2] != "]]":
                    return None
                content = s[open_len:i]
                rest = s[i + 2 :].strip()
            else:
                if s[i : i + 2] == "]]":
                    return None
                content = s[open_len:i]
                rest = s[i + 1 :].strip()
            break
        i += 1
    if content is None or quote is not None:
        return None
    if rest and not rest.startswith("#"):
        return None
    return _split_toml_dotted_key(content)


def _toml_section_matches(header: str | list[str], server_name: str) -> bool:
    if isinstance(header, str):
        if header.strip().startswith("["):
            parts = _split_toml_header(header)
        else:
            parts = _split_toml_dotted_key(header)
    else:
        parts = header
    if not parts or len(parts) < 2:
        return False
    return parts[0] == "mcp_servers" and parts[1] == server_name


def _merge_toml_text(
    path: Path,
    existing_text: str,
    existed: bool,
    server_name: str,
    entry: dict[str, object],
) -> tuple[str, str]:
    current: object | None = None
    current_present = False
    if existing_text.strip() and tomllib is not None:
        try:
            parsed = tomllib.loads(existing_text)
        except Exception as exc:
            raise ValueError(
                f"{path}: existing TOML could not be parsed ({exc}); "
                "refusing to rewrite."
            ) from exc
        mcp_servers = parsed.get("mcp_servers")
        if isinstance(mcp_servers, dict) and server_name in mcp_servers:
            current_present = True
            current = mcp_servers.get(server_name)

    block = _render_toml_mcp_block(server_name, entry)
    lines = existing_text.splitlines(keepends=True)

    headers: list[tuple[int, list[str]]] = []
    for idx, line in enumerate(lines):
        parts = _split_toml_header(line)
        if parts is not None:
            headers.append((idx, parts))

    matching_ranges: list[tuple[int, int]] = []
    for pos, (idx, parts) in enumerate(headers):
        if _toml_section_matches(parts, server_name):
            end = (
                headers[pos + 1][0] if pos + 1 < len(headers) else len(lines)
            )
            trim = end
            while trim > idx + 1 and lines[trim - 1].strip() == "":
                trim -= 1
            matching_ranges.append((idx, trim))

    if current_present and not matching_ranges:
        raise ValueError(
            f"{path}: 'mcp_servers.{server_name}' already exists but was "
            "defined using dotted-key or inline-table syntax (for example "
            f"'mcp_servers.{server_name}.url = ...' or "
            f"'{server_name} = {{ ... }}' under [mcp_servers]). Refusing to "
            "append a duplicate section. Convert it to a standard "
            f"[mcp_servers.{server_name}] table header and re-run."
        )

    if current_present and current == entry:
        return "up-to-date", existing_text

    had_section = bool(matching_ranges)
    if matching_ranges:
        range_by_start = {start: end for start, end in matching_ranges}
        result: list[str] = []
        inserted = False
        idx = 0
        while idx < len(lines):
            if idx in range_by_start:
                if not inserted:
                    result.append(block)
                    inserted = True
                idx = max(range_by_start[idx], idx + 1)
                continue
            result.append(lines[idx])
            idx += 1
        new_text = "".join(result)
        if new_text == existing_text:
            return "up-to-date", existing_text
    else:
        base = existing_text
        if base and not base.endswith("\n"):
            base += "\n"
        sep = "\n" if base.strip() else ""
        new_text = base + sep + block

    if tomllib is not None:
        try:
            tomllib.loads(new_text)
        except Exception as exc:
            raise ValueError(
                f"{path}: refusing to write invalid TOML ({exc})."
            ) from exc

    return ("updated" if (existed and had_section) else "created"), new_text


def sync_mcp_toml(
    path: Path,
    server_name: str,
    entry: dict[str, object],
    dry_run: bool = False,
) -> str:
    """Safely merge [mcp_servers.<server_name>] into a TOML config file."""
    _assert_not_opencode_config(path)
    target = path.resolve() if path.is_symlink() else path
    if dry_run:
        existed = target.is_file()
        existing_text = (
            target.read_text(encoding="utf-8") if existed else ""
        )
        action, _ = _merge_toml_text(
            path, existing_text, existed, server_name, entry
        )
        return _dry_action(action)

    with file_lock(target):
        existed = target.is_file()
        existing_text = (
            target.read_text(encoding="utf-8") if existed else ""
        )
        action, new_text = _merge_toml_text(
            path, existing_text, existed, server_name, entry
        )
        if action == "up-to-date":
            return "up-to-date"
        _atomic_write_text(path, new_text)
    return action


def run_mcp_sync(
    harnesses: list[Harness],
    home: Path,
    transport: str = "stdio",
    server_name: str = "opencode",
    dry_run: bool = False,
    state_file: Path | str | None = None,
) -> list[SyncOutcome]:
    vals = _mcp_values(home, state_file)
    outcomes: list[SyncOutcome] = []
    for harness in harnesses:
        if harness.mcp_config is None:
            continue
        try:
            entry = _mcp_entry_for_harness(harness.key, vals, transport=transport)
            if harness.mcp_format == "toml":
                action = sync_mcp_toml(
                    harness.mcp_config, server_name, entry, dry_run=dry_run
                )
            else:
                action = sync_mcp_json(
                    harness.mcp_config, server_name, entry, dry_run=dry_run
                )
            outcomes.append(
                SyncOutcome(harness.key, f"mcp:{server_name}", action, harness.mcp_config)
            )
        except Exception as exc:
            outcomes.append(
                SyncOutcome(
                    harness.key,
                    f"mcp:{server_name}",
                    "failed",
                    harness.mcp_config,
                    str(exc),
                )
            )
    return outcomes


def _select_harnesses_cli(
    harnesses: list[Harness], raw: str | None
) -> list[Harness]:
    if not raw or raw.strip().lower() == "all":
        return list(harnesses)
    by_key = {h.key: h for h in harnesses}
    chosen: list[Harness] = []
    for item in raw.split(","):
        key = item.strip().lower()
        if not key:
            continue
        if key not in by_key:
            valid = ", ".join(by_key.keys())
            raise ValueError(f"Unknown harness '{key}'. Valid values: {valid}")
        if by_key[key] not in chosen:
            chosen.append(by_key[key])
    return chosen


@dataclass
class DriftItem:
    category: str
    harness: str
    target: str
    status: str
    detail: str = ""


def collect_skill_drift(
    skills: list[Path],
    harnesses: list[Harness],
    manifest: dict[str, object],
) -> list[DriftItem]:
    items: list[DriftItem] = []
    source_names = {skill.name for skill in skills}
    for harness in harnesses:
        tracked = _manifest_skill_names(manifest, harness.key)
        for skill in skills:
            dst = harness.skills_dir / skill.name
            recorded = tracked.get(skill.name)
            try:
                src_hash = tree_hash(skill)
            except ValueError as exc:
                items.append(
                    DriftItem(
                        "skills",
                        harness.key,
                        skill.name,
                        "invalid",
                        str(exc),
                    )
                )
                continue
            if not _exists_any(dst):
                items.append(
                    DriftItem(
                        "skills",
                        harness.key,
                        skill.name,
                        "missing",
                        _pretty_path(dst, Path.home()),
                    )
                )
                continue
            if trees_equal(skill, dst):
                continue
            dst_hash = tree_hash(dst)
            if (
                recorded
                and dst_hash
                and dst_hash != recorded
                and dst_hash != src_hash
            ):
                items.append(
                    DriftItem(
                        "skills",
                        harness.key,
                        skill.name,
                        "conflict",
                        "local modifications detected",
                    )
                )
            else:
                items.append(
                    DriftItem(
                        "skills",
                        harness.key,
                        skill.name,
                        "drift",
                        "destination differs from source",
                    )
                )
        for name in sorted(tracked):
            if name in source_names:
                continue
            dst = harness.skills_dir / name
            if _exists_any(dst):
                items.append(
                    DriftItem(
                        "skills",
                        harness.key,
                        name,
                        "orphan",
                        "removed from source (prune candidate)",
                    )
                )
    return items


def _read_mcp_config_entry(
    path: Path, fmt: str, server_name: str = "opencode"
) -> tuple[str, object | None, str]:
    if not path.is_file():
        return "missing", None, ""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        return "invalid", None, str(exc)
    if fmt == "toml":
        if tomllib is None:
            return "invalid", None, "tomllib is unavailable"
        try:
            parsed = tomllib.loads(text)
        except Exception as exc:
            return "invalid", None, f"invalid TOML: {exc}"
        container = (
            parsed.get("mcp_servers") if isinstance(parsed, dict) else None
        )
    else:
        raw = text.lstrip("\ufeff")
        if not raw.strip():
            return "missing", None, ""
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError as exc:
            return (
                "invalid",
                None,
                f"invalid JSON ({exc.msg} at line {exc.lineno}, column {exc.colno})",
            )
        container = (
            parsed.get("mcpServers") if isinstance(parsed, dict) else None
        )
    if not isinstance(container, dict):
        return "missing", None, ""
    entry = container.get(server_name)
    if entry is None:
        return "missing", None, ""
    return "ok", entry, ""


def collect_mcp_drift(
    harnesses: list[Harness],
    home: Path,
    transport: str = "stdio",
    server_name: str = "opencode",
    state_file: Path | str | None = None,
) -> list[DriftItem]:
    vals = _mcp_values(home, state_file)
    items: list[DriftItem] = []
    for harness in harnesses:
        if harness.mcp_config is None:
            continue
        try:
            expected = _mcp_entry_for_harness(
                harness.key, vals, transport=transport
            )
        except Exception as exc:
            items.append(
                DriftItem(
                    "mcp",
                    harness.key,
                    f"mcp:{server_name}",
                    "error",
                    str(exc),
                )
            )
            continue
        status, current, err = _read_mcp_config_entry(
            harness.mcp_config, harness.mcp_format, server_name
        )
        if status == "missing":
            items.append(
                DriftItem(
                    "mcp",
                    harness.key,
                    f"mcp:{server_name}",
                    "missing",
                    "no opencode MCP entry configured",
                )
            )
        elif status == "invalid":
            items.append(
                DriftItem(
                    "mcp",
                    harness.key,
                    f"mcp:{server_name}",
                    "invalid",
                    err,
                )
            )
        elif current != expected:
            items.append(
                DriftItem(
                    "mcp",
                    harness.key,
                    f"mcp:{server_name}",
                    "drift",
                    f"differs from expected ({transport})",
                )
            )
    return items


def run_check(
    skills: list[Path],
    harnesses: list[Harness],
    home: Path,
    manifest_file: Path,
    transport: str = "stdio",
    do_skills: bool = True,
    do_mcp: bool = True,
    state_file: Path | str | None = None,
) -> int:
    try:
        manifest = load_manifest(manifest_file)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    issues: list[DriftItem] = []
    if do_skills:
        issues.extend(collect_skill_drift(skills, harnesses, manifest))
    if do_mcp:
        issues.extend(
            collect_mcp_drift(
                harnesses,
                home,
                transport=transport,
                state_file=state_file,
            )
        )
    if not issues:
        print("Everything is up to date.")
        return 0
    for item in issues:
        detail = f" ({item.detail})" if item.detail else ""
        print(
            f"DRIFT [{item.category}] {item.harness}/{item.target}: "
            f"{item.status}{detail}"
        )
    print(f"Drift detected: {len(issues)} issue(s).")
    return 2


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _health_url(url: str) -> str | None:
    if not url or "<" in url:
        return None
    try:
        parsed = urlsplit(url)
    except ValueError:
        return None
    if not parsed.scheme or not parsed.netloc:
        return None
    if parsed.scheme not in ("http", "https"):
        return None
    return urlunsplit((parsed.scheme, parsed.netloc, "/health", "", ""))


def _probe_health(health_url: str, timeout: float = 2.0) -> tuple[bool, str]:
    request = urllib.request.Request(
        health_url, method="GET", headers={"User-Agent": "opencode-doctor"}
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=timeout) as response:
            status = getattr(response, "status", None)
            if status is None:
                status = response.getcode()
            try:
                response.read(2048)
            except Exception:
                pass
            code = int(status)
            return (200 <= code < 300), f"HTTP {code}"
    except urllib.error.HTTPError as exc:
        return False, f"HTTP {exc.code}"
    except urllib.error.URLError as exc:
        return False, f"unreachable ({exc.reason})"
    except Exception as exc:
        return False, str(exc)


def _entry_transport_kind(entry: object) -> str:
    if isinstance(entry, dict) and (
        "url" in entry or "serverUrl" in entry
    ):
        return "http"
    return "stdio"


def run_doctor(
    home: Path,
    harnesses: list[Harness],
    skills: list[Path],
    manifest_file: Path,
    state_file: Path | str | None = None,
    timeout: float = 2.0,
    explicit_harnesses: bool = False,
) -> int:
    lines: list[str] = []
    issues: list[str] = []
    warnings: list[str] = []

    def ok(msg: str) -> None:
        lines.append(f"  [ok] {msg}")

    def warn(msg: str) -> None:
        warnings.append(msg)
        lines.append(f"  [warn] {msg}")

    def fail(msg: str) -> None:
        issues.append(msg)
        lines.append(f"  [fail] {msg}")

    def info(msg: str) -> None:
        lines.append(f"  [info] {msg}")

    resolved_state = _mcp_state_file(home, state_file)
    lines.append("OpenCode MCP doctor")
    lines.append(f"State file: {resolved_state}")

    state_data: dict[str, object] | None = None
    if not resolved_state.is_file():
        fail(f"state file not found: {resolved_state}")
    else:
        try:
            raw = resolved_state.read_text(encoding="utf-8")
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("expected a JSON object")
            state_data = parsed
            ok("state file parses cleanly")
        except Exception as exc:
            fail(f"state file is invalid: {exc}")

    live_url = ""
    live_token = ""
    if state_data is not None:
        url_val = state_data.get("url")
        token_val = state_data.get("token")
        pid_val = state_data.get("pid")
        if isinstance(url_val, str) and url_val.strip():
            live_url = url_val.strip()
            ok(f"url: {live_url}")
        else:
            fail("state file is missing a valid 'url'")
        if isinstance(token_val, str) and token_val.strip():
            live_token = token_val.strip()
            ok("token: present")
        else:
            fail("state file is missing a valid 'token'")
        if pid_val is None:
            warn("state file has no 'pid' entry")
        else:
            pid_int: int | None = None
            if isinstance(pid_val, int) and not isinstance(pid_val, bool):
                pid_int = pid_val
            elif isinstance(pid_val, str) and pid_val.strip().isdigit():
                pid_int = int(pid_val.strip())
            if pid_int is None:
                fail(f"state file has an invalid 'pid': {pid_val!r}")
            elif _pid_alive(pid_int):
                ok(f"pid {pid_int} is alive")
            else:
                fail(f"pid {pid_int} is not running (stale state file)")

    if not live_url:
        env_url = os.environ.get("OPENCODE_MCP_URL", "").strip()
        if env_url:
            live_url = env_url
    if not live_token:
        env_token = os.environ.get("OPENCODE_MCP_TOKEN", "").strip()
        if env_token:
            live_token = env_token

    if live_url:
        health = _health_url(live_url)
        if health is None:
            warn(f"cannot derive health URL from {live_url!r}")
        else:
            healthy, detail = _probe_health(health, timeout=timeout)
            if healthy:
                ok(f"health probe {health}: {detail}")
            else:
                fail(f"health probe {health} failed: {detail}")
    else:
        fail("no live MCP server url available for health probe")

    lines.append("")
    lines.append("Harnesses:")
    inspected_harnesses: list[Harness] = []
    for harness in harnesses:
        lines.append(f"  {harness.key} ({harness.label})")
        root_dir = harness.skills_dir.parent
        installed = _exists_any(root_dir) or (
            harness.mcp_config is not None
            and _exists_any(harness.mcp_config)
        )
        if not explicit_harnesses and not installed:
            info(f"{harness.key}: not installed (skipped)")
            continue
        inspected_harnesses.append(harness)
        if harness.mcp_config is None:
            lines.append("    MCP config: (none)")
        else:
            lines.append(f"    MCP config: {harness.mcp_config}")
            status, entry, err = _read_mcp_config_entry(
                harness.mcp_config, harness.mcp_format, "opencode"
            )
            if status == "missing":
                warn(f"{harness.key}: opencode MCP entry is missing")
            elif status == "invalid":
                fail(f"{harness.key}: MCP config parse error: {err}")
            elif isinstance(entry, dict):
                kind = _entry_transport_kind(entry)
                ok(f"{harness.key}: opencode configured as {kind}")
                if kind == "http":
                    entry_url = entry.get("url") or entry.get("serverUrl")
                    if not isinstance(entry_url, str) or not entry_url:
                        fail(
                            f"{harness.key}: opencode HTTP entry is missing a URL"
                        )
                    elif live_url and entry_url != live_url:
                        fail(
                            f"{harness.key}: HTTP URL drift "
                            f"(config {entry_url} != live {live_url})"
                        )
                    elif live_url:
                        ok(f"{harness.key}: HTTP URL matches live server")
                    if "bearer_token_env_var" in entry:
                        env_name = entry.get("bearer_token_env_var")
                        if not isinstance(env_name, str) or not env_name:
                            fail(
                                f"{harness.key}: bearer_token_env_var is invalid"
                            )
                        else:
                            env_value = os.environ.get(env_name, "").strip()
                            if not env_value:
                                fail(
                                    f"{harness.key}: environment variable "
                                    f"'{env_name}' is unset; export the token "
                                    "or use the stdio proxy "
                                    "(re-run with --mcp-transport stdio)"
                                )
                            elif live_token and env_value != live_token:
                                fail(
                                    f"{harness.key}: token in environment "
                                    f"variable '{env_name}' differs from the "
                                    "live token"
                                )
                            elif live_token:
                                ok(
                                    f"{harness.key}: environment variable "
                                    f"'{env_name}' matches live token"
                                )
                            else:
                                warn(
                                    f"{harness.key}: environment variable "
                                    f"'{env_name}' is set but no live token "
                                    "is available to verify"
                                )
                    else:
                        headers = entry.get("headers")
                        auth = None
                        if isinstance(headers, dict):
                            for key, value in headers.items():
                                if (
                                    isinstance(key, str)
                                    and key.lower() == "authorization"
                                ):
                                    auth = value
                                    break
                        if not isinstance(auth, str) or not auth.strip():
                            fail(
                                f"{harness.key}: opencode HTTP entry has no "
                                "Authorization header"
                            )
                        else:
                            bearer = auth.strip()
                            token = (
                                bearer[7:].strip()
                                if bearer.lower().startswith("bearer ")
                                else bearer
                            )
                            if not live_token:
                                warn(
                                    f"{harness.key}: no live token available "
                                    "to verify Authorization header"
                                )
                            elif token != live_token:
                                fail(
                                    f"{harness.key}: HTTP Bearer token drift "
                                    "(config token differs from live token)"
                                )
                            else:
                                ok(
                                    f"{harness.key}: Authorization Bearer "
                                    "token matches live token"
                                )

    lines.append("")
    lines.append("Skills:")
    lines.append(f"  Source skills: {len(skills)}")
    try:
        manifest = load_manifest(manifest_file)
    except ValueError as exc:
        fail(f"manifest error: {exc}")
        manifest = _empty_manifest()
    skill_drift = collect_skill_drift(skills, inspected_harnesses, manifest)
    if skill_drift:
        warnings.append(f"{len(skill_drift)} skill drift issue(s)")
        lines.append(
            f"  [warn] {len(skill_drift)} drift issue(s) vs manifest/source"
        )
        for item in skill_drift[:10]:
            lines.append(
                f"    - {item.harness}/{item.target}: {item.status}"
            )
        if len(skill_drift) > 10:
            lines.append(f"    ... and {len(skill_drift) - 10} more")
    else:
        lines.append("  [ok] all skills in sync with source")

    lines.append("")
    if issues:
        lines.append(
            f"Summary: unhealthy — {len(issues)} critical issue(s), "
            f"{len(warnings)} warning(s)."
        )
    else:
        suffix = f" ({len(warnings)} warning(s))" if warnings else ""
        lines.append(f"Summary: healthy{suffix}.")
    print("\n".join(lines))
    return 1 if issues else 0


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Sync cross-harness skill folders and OpenCode MCP server config "
            "into Claude Code, Codex, Antigravity, and Cursor "
            "(Linux/macOS/Windows)."
        )
    )
    parser.add_argument(
        "--source",
        type=Path,
        default=Path(__file__).resolve().parent,
        help="Folder containing skill directories (default: script folder).",
    )
    parser.add_argument(
        "--home",
        type=Path,
        default=None,
        help="Override home directory used to resolve harness folders.",
    )
    parser.add_argument(
        "--harnesses",
        type=str,
        default=None,
        help=(
            "Comma-separated harness keys to sync non-interactively "
            "(e.g. 'antigravity,claude,codex' or 'all')."
        ),
    )
    parser.add_argument(
        "--all",
        dest="sync_all",
        action="store_true",
        help="Sync all supported harnesses non-interactively (no TTY required).",
    )
    parser.add_argument(
        "--sync-mcp",
        "--mcp-only",
        dest="mcp_only",
        action="store_true",
        help=(
            "Sync only the OpenCode MCP server config (safely merges 'opencode' "
            "without overwriting other servers) and exit. No TTY required."
        ),
    )
    parser.add_argument(
        "--no-mcp",
        "--skills-only",
        dest="no_mcp",
        action="store_true",
        help="Sync only skill folders; skip MCP config registration.",
    )
    parser.add_argument(
        "--mcp-transport",
        choices=("stdio", "http"),
        default="stdio",
        help=(
            "MCP transport to register when syncing MCP config: 'stdio' "
            "(default, durable auto-reconnecting proxy) or 'http'."
        ),
    )
    parser.add_argument(
        "--print-mcp",
        "--mcp-config",
        dest="print_mcp",
        action="store_true",
        help=(
            "Print ready-to-paste MCP server config snippets (Streamable HTTP and "
            "stdio proxy) for Antigravity, Claude Code, Codex, and Cursor, then exit. "
            "Does not require a TTY and never writes files."
        ),
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        default=None,
        help=(
            "Override the cross-harness state manifest path (default: "
            "$XDG_STATE_HOME/opencode/cross-harness-manifest.json)."
        ),
    )
    parser.add_argument(
        "--state-file",
        type=Path,
        default=None,
        help=(
            "Override the OpenCode MCP state file path (default: "
            "$OPENCODE_MCP_STATE_FILE or $XDG_STATE_HOME/opencode/mcp-server.json)."
        ),
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help=(
            "Discover, detect drift/conflicts, and preview skill, prune, and MCP "
            "changes without writing any files or modifying the manifest."
        ),
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help=(
            "Report skill or MCP config drift across selected harnesses without "
            "writing. Exits 0 when up to date, 2 when drift/missing/stale/conflict "
            "is found."
        ),
    )
    parser.add_argument(
        "--prune",
        action="store_true",
        help=(
            "Remove skills previously installed by sync.py (tracked in the "
            "manifest) that are no longer present in the source folder. Never "
            "removes untracked user skills."
        ),
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help=(
            "Overwrite destination skills even when local manual edits are "
            "detected (manifest-hash conflict)."
        ),
    )
    parser.add_argument(
        "--doctor",
        action="store_true",
        help=(
            "Run read-only MCP/skill health diagnostics (state file, PID, /health "
            "probe, harness configs and token drift). Exits 0 when healthy, 1 when "
            "critical issues are found."
        ),
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    source = args.source.expanduser().resolve()
    home = args.home.expanduser().resolve() if args.home else Path.home()
    if args.print_mcp:
        return print_mcp_config(home, state_file=args.state_file)
    harnesses = harness_targets(home)
    skills = discover_skills(source)
    manifest_file = manifest_path(home, args.manifest)

    if args.doctor:
        doctor_harnesses = harnesses
        explicit_harnesses = False
        if args.harnesses:
            try:
                doctor_harnesses = _select_harnesses_cli(
                    harnesses, args.harnesses
                )
            except ValueError as exc:
                print(f"error: {exc}", file=sys.stderr)
                return 2
            explicit_harnesses = True
        return run_doctor(
            home,
            doctor_harnesses,
            skills,
            manifest_file,
            state_file=args.state_file,
            explicit_harnesses=explicit_harnesses,
        )

    non_interactive = bool(
        args.mcp_only
        or args.sync_all
        or args.harnesses
        or args.check
        or args.dry_run
    )
    if non_interactive:
        raw = args.harnesses
        if args.sync_all or (
            raw is None and (args.check or args.dry_run)
        ):
            raw = "all"
        try:
            chosen = _select_harnesses_cli(harnesses, raw)
        except ValueError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
        if not chosen:
            print("error: no harnesses selected.", file=sys.stderr)
            return 2
    else:
        if not sys.stdin.isatty() or not sys.stdout.isatty():
            print(
                "error: this script needs an interactive terminal (TTY) for the TUI "
                "(or pass --all / --harnesses / --sync-mcp / --check / --doctor).",
                file=sys.stderr,
            )
            return 2
        try:
            chosen = run_tui(source, home, harnesses, skills)
        except KeyboardInterrupt:
            return 130
        if not chosen:
            print("Sync cancelled.")
            return 0

    if args.check:
        return run_check(
            skills,
            chosen,
            home,
            manifest_file,
            transport=args.mcp_transport,
            do_skills=not args.mcp_only,
            do_mcp=not args.no_mcp,
            state_file=args.state_file,
        )

    try:
        manifest = load_manifest(manifest_file)
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    do_skills = not args.mcp_only
    do_mcp = not args.no_mcp

    if args.dry_run:
        print(
            _paint("  DRY RUN — no files will be written.", S_YELLOW)
        )

    outcomes: list[SyncOutcome] = []
    if do_skills:
        print(
            _paint("  Syncing ", S_SUB)
            + _paint(str(len(skills)), S_PINK)
            + _paint(" skill(s) to ", S_SUB)
            + _paint(str(len(chosen)), S_ACCENT)
            + _paint(" harness folder(s)...", S_SUB)
        )
        outcomes.extend(
            run_sync(
                skills,
                chosen,
                manifest=manifest,
                home=home,
                manifest_file=manifest_file,
                force=args.force,
                dry_run=args.dry_run,
                prune=args.prune,
                source=source,
            )
        )

    if do_mcp:
        print(
            _paint("  Syncing ", S_SUB)
            + _paint(f"MCP ({args.mcp_transport})", S_PINK)
            + _paint(" to ", S_SUB)
            + _paint(str(len(chosen)), S_ACCENT)
            + _paint(" harness config(s)...", S_SUB)
        )
        outcomes.extend(
            run_mcp_sync(
                chosen,
                home,
                transport=args.mcp_transport,
                dry_run=args.dry_run,
                state_file=args.state_file,
            )
        )

    failures = 0
    conflicts = 0
    action_styles = {
        "created": (_CHECK, S_GREEN_B),
        "updated": (_DOT, S_ACCENT),
        "up-to-date": (_DOT, S_SUB),
        "failed": (_CROSS, S_RED),
        "conflict": (_CROSS, S_YELLOW),
        "removed": ("-", S_YELLOW),
        "would-create": (_CHECK, S_GREEN_B),
        "would-update": (_DOT, S_ACCENT),
        "would-remove": ("-", S_YELLOW),
    }
    print()
    for outcome in outcomes:
        icon, style = action_styles.get(outcome.action, ("?", S_SUB))
        label = f"{outcome.harness}/{outcome.skill}"
        badge = _paint(f"  {icon} {outcome.action.upper():<12}", style)
        if outcome.action == "failed":
            failures += 1
            print(f"{badge} {label}: {outcome.error}")
        elif outcome.action == "conflict":
            conflicts += 1
            reason = outcome.error or (
                "local edits detected; use --force to overwrite"
            )
            print(
                f"{badge} {_paint(label, S_WHITE_B)} "
                f"{_paint('->', S_BORDER)} "
                f"{_paint(_pretty_path(outcome.path, home), S_SUB)} "
                f"{_paint(f'({reason})', S_YELLOW)}"
            )
        else:
            print(
                f"{badge} {_paint(label, S_WHITE_B)} "
                f"{_paint('->', S_BORDER)} "
                f"{_paint(_pretty_path(outcome.path, home), S_SUB)}"
            )
    print()
    if failures:
        print(
            _paint(f"  Finished with {failures} failure(s).", S_RED),
            file=sys.stderr,
        )
        return 1
    if conflicts:
        print(
            _paint(
                f"  Finished with {conflicts} conflict(s) skipped "
                "(use --force to overwrite).",
                S_YELLOW,
            ),
            file=sys.stderr,
        )
        return 1
    if args.dry_run:
        print(_paint("  Dry run complete — no files written.", S_GREEN_B))
    else:
        print(_paint("  Sync complete.", S_GREEN_B))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())