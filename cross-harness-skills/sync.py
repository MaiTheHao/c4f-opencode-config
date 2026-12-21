#!/usr/bin/env python3
"""Cross-harness skill sync TUI.

Shows a terminal UI to pick which harness skill folders (Claude, Codex,
Antigravity) should receive the skill folders found next to this script.
Works on Linux, macOS, and Windows using only the Python standard library.
"""

from __future__ import annotations

import argparse
import filecmp
import os
import shutil
import sys
import tempfile
import unicodedata
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Harness:
    key: str
    label: str
    skills_dir: Path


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
    """Resolve per-OS default skill directories for each supported harness."""
    claude_root = _env_path("CLAUDE_CONFIG_DIR", home / ".claude")
    codex_root = _env_path("CODEX_HOME", home / ".codex")
    antigravity_root = _env_path(
        "ANTIGRAVITY_CONFIG_DIR", home / ".gemini" / "config"
    )
    return [
        Harness("claude", "Claude Code", claude_root / "skills"),
        Harness("codex", "Codex", codex_root / "skills"),
        Harness("antigravity", "Antigravity", antigravity_root / "skills"),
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


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "TUI to sync cross-harness skill folders into Claude, Codex, "
            "and Antigravity skill directories (Linux/macOS/Windows)."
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
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    source = args.source.expanduser().resolve()
    home = args.home.expanduser().resolve() if args.home else Path.home()
    harnesses = harness_targets(home)
    skills = discover_skills(source)

    if not sys.stdin.isatty() or not sys.stdout.isatty():
        print(
            "error: this script needs an interactive terminal (TTY) for the TUI.",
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

    print(
        _paint("  Syncing ", S_SUB)
        + _paint(str(len(skills)), S_PINK)
        + _paint(" skill(s) to ", S_SUB)
        + _paint(str(len(chosen)), S_ACCENT)
        + _paint(" harness folder(s)...", S_SUB)
    )
    outcomes = run_sync(skills, chosen)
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