#!/usr/bin/env python3
"""Cross-harness skill sync TUI.

Shows a terminal UI to pick which harness skill folders (Claude, Codex,
Antigravity) should receive the skill folders found next to this script.
Works on Linux, macOS, and Windows using only the Python standard library.
"""

from __future__ import annotations

import argparse
import filecmp
import json
import os
import re
import shutil
import sys
import tempfile
import unicodedata
from dataclasses import dataclass
from pathlib import Path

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


def trees_equal(src: Path, dst: Path) -> bool:
    if dst.is_symlink() or not dst.is_dir():
        return False
    src_entries = {p.relative_to(src) for p in src.rglob("*")}
    dst_entries = {p.relative_to(dst) for p in dst.rglob("*")}
    if src_entries != dst_entries:
        return False
    for rel in src_entries:
        left = src / rel
        right = dst / rel
        if left.is_dir() != right.is_dir():
            return False
        if left.is_file() and not filecmp.cmp(left, right, shallow=False):
            return False
    return True


def sync_skill(src: Path, dst: Path) -> str:
    """Mirror one skill folder into a target directory.

    Returns one of: created, updated, up-to-date.
    """
    if _exists_any(dst) and trees_equal(src, dst):
        return "up-to-date"

    action = "updated" if _exists_any(dst) else "created"
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(
        tempfile.mkdtemp(prefix=f".{dst.name}.tmp-", dir=str(dst.parent))
    )
    backup: Path | None = None
    try:
        shutil.copytree(src, tmp_dir, dirs_exist_ok=True)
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


def run_sync(
    skills: list[Path], harnesses: list[Harness]
) -> list[SyncOutcome]:
    outcomes: list[SyncOutcome] = []
    for harness in harnesses:
        for skill in skills:
            dst = harness.skills_dir / skill.name
            try:
                action = sync_skill(skill, dst)
                outcomes.append(SyncOutcome(harness.key, skill.name, action, dst))
            except Exception as exc:
                outcomes.append(
                    SyncOutcome(harness.key, skill.name, "failed", dst, str(exc))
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
            "Sync skills into Claude Code, Codex, and Antigravity",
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

def run_tui(
    source: Path,
    home: Path,
    harnesses: list[Harness],
    skills: list[Path],
) -> list[Harness] | None:
    if not harnesses:
        return None
    selected = [True] * len(harnesses)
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


def _mcp_state_file(home: Path) -> Path:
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


def _mcp_values(home: Path) -> dict[str, str]:
    """Return live url/token/port from mcp-server.json (or env), else placeholders."""
    state_file = _mcp_state_file(home)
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
            from urllib.parse import urlparse

            parsed = urlparse(url)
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


def print_mcp_config(home: Path) -> int:
    vals = _mcp_values(home)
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
    name = path.name.lower()
    if name in ("opencode.json", "opencode.jsonc"):
        raise ValueError(
            f"Refusing to write opencode MCP into {path} (self-recursion guard)."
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


def sync_mcp_json(
    path: Path, server_name: str, entry: dict[str, object]
) -> str:
    """Safely merge mcpServers.<server_name> into a JSON config file."""
    _assert_not_opencode_config(path)
    target = path.resolve() if path.is_symlink() else path
    existed = target.is_file()
    if existed:
        raw = target.read_text(encoding="utf-8")
        if raw.strip():
            data = json.loads(raw)
        else:
            data = {}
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
        return "up-to-date"

    servers[server_name] = entry
    rendered = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    _atomic_write_text(path, rendered)
    return "updated" if (existed and had_key) else "created"


_TOML_SECTION_RE = re.compile(r"^\s*\[([^\[\]]+)\]\s*(?:#.*)?$")


def _toml_section_matches(header: str, server_name: str) -> bool:
    parts = [p.strip().strip('"').strip("'") for p in header.split(".")]
    return parts == ["mcp_servers", server_name]


def sync_mcp_toml(
    path: Path, server_name: str, entry: dict[str, object]
) -> str:
    """Safely merge [mcp_servers.<server_name>] into a TOML config file."""
    _assert_not_opencode_config(path)
    target = path.resolve() if path.is_symlink() else path
    existed = target.is_file()
    existing_text = target.read_text(encoding="utf-8") if existed else ""

    if existing_text.strip() and tomllib is not None:
        parsed = tomllib.loads(existing_text)
        current = (parsed.get("mcp_servers") or {}).get(server_name)
        if current == entry:
            return "up-to-date"

    block = _render_toml_mcp_block(server_name, entry)
    lines = existing_text.splitlines(keepends=True)

    start_idx: int | None = None
    end_idx: int | None = None
    for idx, line in enumerate(lines):
        m = _TOML_SECTION_RE.match(line)
        if not m:
            continue
        if start_idx is None:
            if _toml_section_matches(m.group(1), server_name):
                start_idx = idx
        else:
            end_idx = idx
            break

    had_section = start_idx is not None
    if start_idx is not None:
        if end_idx is None:
            end_idx = len(lines)
        trim_end = end_idx
        while trim_end > start_idx + 1 and lines[trim_end - 1].strip() == "":
            trim_end -= 1
        new_lines = lines[:start_idx] + [block] + lines[trim_end:]
        new_text = "".join(new_lines)
        if new_text == existing_text:
            return "up-to-date"
    else:
        if existing_text and not existing_text.endswith("\n"):
            existing_text += "\n"
        sep = "\n" if existing_text.strip() else ""
        new_text = existing_text + sep + block

    if tomllib is not None:
        tomllib.loads(new_text)

    _atomic_write_text(path, new_text)
    return "updated" if (existed and had_section) else "created"


def run_mcp_sync(
    harnesses: list[Harness],
    home: Path,
    transport: str = "stdio",
    server_name: str = "opencode",
) -> list[SyncOutcome]:
    vals = _mcp_values(home)
    outcomes: list[SyncOutcome] = []
    for harness in harnesses:
        if harness.mcp_config is None:
            continue
        try:
            entry = _mcp_entry_for_harness(harness.key, vals, transport=transport)
            if harness.mcp_format == "toml":
                action = sync_mcp_toml(harness.mcp_config, server_name, entry)
            else:
                action = sync_mcp_json(harness.mcp_config, server_name, entry)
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


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Sync cross-harness skill folders and OpenCode MCP server config "
            "into Claude Code, Codex, and Antigravity (Linux/macOS/Windows)."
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
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    source = args.source.expanduser().resolve()
    home = args.home.expanduser().resolve() if args.home else Path.home()
    if args.print_mcp:
        return print_mcp_config(home)
    harnesses = harness_targets(home)
    skills = discover_skills(source)

    non_interactive = bool(args.mcp_only or args.sync_all or args.harnesses)
    if non_interactive:
        try:
            chosen = _select_harnesses_cli(
                harnesses, "all" if args.sync_all else args.harnesses
            )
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
                "(or pass --all / --harnesses / --sync-mcp).",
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

    do_skills = not args.mcp_only
    do_mcp = not args.no_mcp

    outcomes: list[SyncOutcome] = []
    if do_skills:
        print(
            _paint("  Syncing ", S_SUB)
            + _paint(str(len(skills)), S_PINK)
            + _paint(" skill(s) to ", S_SUB)
            + _paint(str(len(chosen)), S_ACCENT)
            + _paint(" harness folder(s)...", S_SUB)
        )
        outcomes.extend(run_sync(skills, chosen))

    if do_mcp:
        print(
            _paint("  Syncing ", S_SUB)
            + _paint(f"MCP ({args.mcp_transport})", S_PINK)
            + _paint(" to ", S_SUB)
            + _paint(str(len(chosen)), S_ACCENT)
            + _paint(" harness config(s)...", S_SUB)
        )
        outcomes.extend(run_mcp_sync(chosen, home, transport=args.mcp_transport))

    failures = 0
    action_styles = {
        "created": (_CHECK, S_GREEN_B),
        "updated": (_DOT, S_ACCENT),
        "up-to-date": (_DOT, S_SUB),
        "failed": (_CROSS, S_RED),
    }
    print()
    for outcome in outcomes:
        icon, style = action_styles.get(outcome.action, ("?", S_SUB))
        label = f"{outcome.harness}/{outcome.skill}"
        badge = _paint(f"  {icon} {outcome.action.upper():<10}", style)
        if outcome.action == "failed":
            failures += 1
            print(f"{badge} {label}: {outcome.error}")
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
    print(_paint("  Sync complete.", S_GREEN_B))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())