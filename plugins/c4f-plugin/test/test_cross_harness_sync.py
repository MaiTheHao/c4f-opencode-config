import hashlib
import importlib.util
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

try:
    import tomllib
except ImportError:  # pragma: no cover - Python < 3.11
    tomllib = None

REPO_ROOT = Path(__file__).resolve().parents[3]
SYNC_PATH = REPO_ROOT / "cross-harness" / "sync.py"
_spec = importlib.util.spec_from_file_location("cross_harness_sync", SYNC_PATH)
assert _spec is not None and _spec.loader is not None
sync = importlib.util.module_from_spec(_spec)
sys.modules["cross_harness_sync"] = sync
_spec.loader.exec_module(sync)


class _HealthHandler(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        if self.path == "/health":
            body = b'{"status":"ok"}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, format, *args):  # noqa: A002
        return


_ENV_KEYS = (
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "ANTIGRAVITY_CONFIG_DIR",
    "CURSOR_CONFIG_DIR",
    "XDG_STATE_HOME",
    "OPENCODE_CROSS_HARNESS_MANIFEST",
    "OPENCODE_MCP_STATE_FILE",
    "OPENCODE_MCP_URL",
    "OPENCODE_MCP_TOKEN",
)


class CrossHarnessSyncTest(unittest.TestCase):
    def setUp(self):
        self._temp = tempfile.TemporaryDirectory()
        self.root = Path(self._temp.name).resolve()
        self.home = self.root / "home"
        self.home.mkdir()
        self.source = self.root / "source"
        self.source.mkdir()

        self.claude_root = self.root / "claude"
        self.codex_root = self.root / "codex"
        self.antigravity_root = self.root / "antigravity"
        self.cursor_root = self.root / "cursor"
        self.state_dir = self.root / "state"
        self.manifest_file = (
            self.state_dir / "opencode" / "cross-harness-manifest.json"
        )
        self.state_file = (
            self.state_dir / "opencode" / "mcp-server.json"
        )
        env = {
            "HOME": str(self.home),
            "CLAUDE_CONFIG_DIR": str(self.claude_root),
            "CODEX_HOME": str(self.codex_root),
            "ANTIGRAVITY_CONFIG_DIR": str(self.antigravity_root),
            "CURSOR_CONFIG_DIR": str(self.cursor_root),
            "XDG_STATE_HOME": str(self.state_dir),
            "OPENCODE_CROSS_HARNESS_MANIFEST": str(self.manifest_file),
            "OPENCODE_MCP_STATE_FILE": str(self.state_file),
        }
        self._env_patch = mock.patch.dict(os.environ, env, clear=False)
        self._env_patch.start()
        for key in _ENV_KEYS:
            if key not in env:
                os.environ.pop(key, None)

    def tearDown(self):
        self._env_patch.stop()
        self._temp.cleanup()

    # -- helpers ---------------------------------------------------------

    def base_args(self):
        return [
            "--source",
            str(self.source),
            "--home",
            str(self.home),
        ]

    def run_main(self, extra_args):
        out = io.StringIO()
        err = io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = sync.main(self.base_args() + list(extra_args))
        return code, out.getvalue(), err.getvalue()

    def make_skill(self, name, files=None, symlinks=None):
        skill = self.source / name
        skill.mkdir(parents=True, exist_ok=True)
        (skill / "SKILL.md").write_text(f"# {name}\n", encoding="utf-8")
        for rel, content in (files or {}).items():
            path = skill / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(content, bytes):
                path.write_bytes(content)
            else:
                path.write_text(content, encoding="utf-8")
        for rel, target in (symlinks or {}).items():
            path = skill / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            os.symlink(target, path)
        return skill

    def load_manifest(self):
        return json.loads(self.manifest_file.read_text(encoding="utf-8"))

    def start_health_server(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), _HealthHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server, server.server_address[1]

    def write_state(self, url, token, pid):
        self.state_file.parent.mkdir(parents=True, exist_ok=True)
        self.state_file.write_text(
            json.dumps({"url": url, "token": token, "pid": pid}),
            encoding="utf-8",
        )

    # -- 1. manifest / hashing / exclusions / symlinks -------------------

    def test_sync_creates_manifest_ignores_artifacts_and_preserves_symlinks(self):
        skill = self.make_skill(
            "alpha",
            files={
                "notes.txt": "hello\n",
                "__pycache__/cache.pyc": b"junk",
                "node_modules/pkg/index.js": "junk",
                ".git/HEAD": "ref: refs/heads/main\n",
                ".DS_Store": b"junk",
                "ignored.pyc": b"junk",
            },
            symlinks={"link.md": "SKILL.md"},
        )
        hash_before = sync.tree_hash(skill)
        self.assertEqual(len(hash_before), 64)

        # More ignored artifacts must not change the tree hash.
        (skill / ".git" / "config").write_text("extra", encoding="utf-8")
        (skill / "__pycache__" / "other.pyc").write_bytes(b"more")
        (skill / "another.pyc").write_bytes(b"more")
        self.assertEqual(sync.tree_hash(skill), hash_before)

        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp"]
        )
        self.assertEqual(code, 0, out + err)

        dst = self.claude_root / "skills" / "alpha"
        self.assertTrue((dst / "SKILL.md").is_file())
        self.assertEqual((dst / "notes.txt").read_text(), "hello\n")
        for ignored in (
            ".git",
            "__pycache__",
            "node_modules",
            ".DS_Store",
            "ignored.pyc",
        ):
            self.assertFalse((dst / ignored).exists(), ignored)
        self.assertTrue((dst / "link.md").is_symlink())
        self.assertEqual(os.readlink(dst / "link.md"), "SKILL.md")
        self.assertEqual(sync.tree_hash(dst), hash_before)

        manifest = self.load_manifest()
        record = manifest["harnesses"]["claude"]["skills"]["alpha"]
        self.assertEqual(record["hash"], hash_before)
        # Unselected harness roots must not be created.
        self.assertFalse(self.cursor_root.exists())
        self.assertFalse(self.codex_root.exists())

    # -- 1b. symlink escape & self-recursion guards ----------------------

    def test_rejects_escaping_symlinks_while_allowing_internal_relative(self):
        good = self.make_skill(
            "good", symlinks={"nested/link.md": "../SKILL.md"}
        )
        self.assertEqual(len(sync.tree_hash(good)), 64)

        abs_skill = self.source / "bad-abs"
        abs_skill.mkdir()
        (abs_skill / "SKILL.md").write_text("# bad\n", encoding="utf-8")
        os.symlink("/etc/passwd", abs_skill / "escape.md")
        with self.assertRaises(ValueError):
            sync.tree_hash(abs_skill)

        rel_skill = self.source / "bad-rel"
        rel_skill.mkdir()
        (rel_skill / "SKILL.md").write_text("# bad\n", encoding="utf-8")
        os.symlink("../outside.txt", rel_skill / "escape.md")
        with self.assertRaises(ValueError):
            sync.tree_hash(rel_skill)

        code, out, err = self.run_main(["--harnesses", "claude", "--no-mcp"])
        self.assertEqual(code, 1, out + err)
        self.assertIn("FAILED", out)
        self.assertIn("bad-abs", out)
        self.assertIn("bad-rel", out)
        dst_root = self.claude_root / "skills"
        self.assertFalse((dst_root / "bad-abs").exists())
        self.assertFalse((dst_root / "bad-rel").exists())
        self.assertTrue((dst_root / "good").is_dir())
        self.assertTrue(
            (dst_root / "good" / "nested" / "link.md").is_symlink()
        )

    def test_symlink_into_opencode_config_is_refused(self):
        real_dir = self.root / "opencode-cfg"
        real_dir.mkdir()
        real = real_dir / "opencode.json"
        real.write_text("{}\n", encoding="utf-8")
        link = self.claude_root / "mcp.json"
        link.parent.mkdir(parents=True, exist_ok=True)
        os.symlink(real, link)
        with self.assertRaises(ValueError):
            sync.sync_mcp_json(link, "opencode", {"command": "node"})
        self.assertEqual(real.read_text(encoding="utf-8"), "{}\n")

    # -- 2. conflict detection & --force ---------------------------------

    def test_conflict_protects_local_edits_until_force(self):
        self.make_skill("alpha")
        dst = self.claude_root / "skills" / "alpha"
        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp"]
        )
        self.assertEqual(code, 0, out + err)
        original_hash = self.load_manifest()["harnesses"]["claude"][
            "skills"
        ]["alpha"]["hash"]
        self.assertEqual(original_hash, sync.tree_hash(dst))

        (dst / "SKILL.md").write_text("local edit\n", encoding="utf-8")
        edited_hash = sync.tree_hash(dst)
        self.assertNotEqual(edited_hash, original_hash)

        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp"]
        )
        self.assertEqual(code, 1, out + err)
        self.assertIn("CONFLICT", out)
        self.assertEqual((dst / "SKILL.md").read_text(), "local edit\n")
        self.assertEqual(
            self.load_manifest()["harnesses"]["claude"]["skills"]["alpha"][
                "hash"
            ],
            original_hash,
        )

        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp", "--force"]
        )
        self.assertEqual(code, 0, out + err)
        self.assertEqual((dst / "SKILL.md").read_text(), "# alpha\n")
        self.assertEqual(sync.tree_hash(dst), original_hash)

    # -- 3. prune --------------------------------------------------------

    def test_prune_removes_tracked_deleted_skills_but_keeps_user_skills(self):
        self.make_skill("alpha")
        self.make_skill("beta")
        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp"]
        )
        self.assertEqual(code, 0, out + err)

        skills_root = self.claude_root / "skills"
        user_skill = skills_root / "my-user-skill"
        user_skill.mkdir(parents=True)
        (user_skill / "SKILL.md").write_text("user made\n", encoding="utf-8")

        shutil.rmtree(self.source / "beta")

        # Dry-run prune previews removal without touching disk or manifest.
        before_manifest = self.manifest_file.read_text(encoding="utf-8")
        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp", "--prune", "--dry-run"]
        )
        self.assertEqual(code, 0, out + err)
        self.assertIn("WOULD-REMOVE", out)
        self.assertTrue((skills_root / "beta").is_dir())
        self.assertEqual(
            self.manifest_file.read_text(encoding="utf-8"), before_manifest
        )

        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp", "--prune"]
        )
        self.assertEqual(code, 0, out + err)
        self.assertFalse((skills_root / "beta").exists())
        self.assertTrue((skills_root / "alpha").is_dir())
        self.assertTrue(user_skill.is_dir())
        tracked = self.load_manifest()["harnesses"]["claude"]["skills"]
        self.assertEqual(sorted(tracked.keys()), ["alpha"])

    def test_prune_refuses_mismatched_source_and_local_edits_unless_force(self):
        self.make_skill("alpha")
        self.make_skill("beta")
        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp"]
        )
        self.assertEqual(code, 0, out + err)
        manifest = self.load_manifest()
        resolved_source = str(self.source.resolve())
        self.assertEqual(
            manifest["harnesses"]["claude"]["source"], resolved_source
        )
        self.assertEqual(
            manifest["harnesses"]["claude"]["skills"]["alpha"]["source"],
            resolved_source,
        )

        # A different --source must not prune skills tracked from this one.
        other_source = self.root / "other-source"
        other_source.mkdir()
        code, out, err = self.run_main(
            [
                "--source",
                str(other_source),
                "--harnesses",
                "claude",
                "--no-mcp",
                "--prune",
            ]
        )
        self.assertEqual(code, 1, out + err)
        self.assertIn("CONFLICT", out)
        skills_root = self.claude_root / "skills"
        self.assertTrue((skills_root / "alpha").is_dir())
        self.assertTrue((skills_root / "beta").is_dir())
        still_tracked = self.load_manifest()["harnesses"]["claude"]["skills"]
        self.assertEqual(sorted(still_tracked.keys()), ["alpha", "beta"])

        # --force overrides the source mismatch guard.
        code, out, err = self.run_main(
            [
                "--source",
                str(other_source),
                "--harnesses",
                "claude",
                "--no-mcp",
                "--prune",
                "--force",
            ]
        )
        self.assertEqual(code, 0, out + err)
        self.assertFalse((skills_root / "alpha").exists())
        self.assertFalse((skills_root / "beta").exists())
        self.assertEqual(
            self.load_manifest()["harnesses"]["claude"]["skills"], {}
        )

        # Re-sync, then remove beta from source and edit beta locally.
        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp"]
        )
        self.assertEqual(code, 0, out + err)
        beta_dst = skills_root / "beta"
        (beta_dst / "SKILL.md").write_text("local edit\n", encoding="utf-8")
        shutil.rmtree(self.source / "beta")

        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp", "--prune"]
        )
        self.assertEqual(code, 1, out + err)
        self.assertIn("CONFLICT", out)
        self.assertTrue(beta_dst.is_dir())
        self.assertEqual(
            (beta_dst / "SKILL.md").read_text(encoding="utf-8"),
            "local edit\n",
        )
        tracked = self.load_manifest()["harnesses"]["claude"]["skills"]
        self.assertIn("beta", tracked)

        # --force allows pruning the locally modified orphan.
        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp", "--prune", "--force"]
        )
        self.assertEqual(code, 0, out + err)
        self.assertFalse(beta_dst.exists())
        self.assertTrue((skills_root / "alpha").is_dir())
        tracked = self.load_manifest()["harnesses"]["claude"]["skills"]
        self.assertEqual(sorted(tracked.keys()), ["alpha"])

    # -- 4. dry-run & check ----------------------------------------------

    def test_dry_run_and_check_leave_disk_untouched(self):
        self.make_skill("alpha")

        # Missing skill => drift exit 2, no files/manifest written.
        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp", "--check"]
        )
        self.assertEqual(code, 2, out + err)
        self.assertIn("DRIFT", out)
        self.assertFalse((self.claude_root).exists())
        self.assertFalse(self.manifest_file.exists())

        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp"]
        )
        self.assertEqual(code, 0, out + err)

        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp", "--check"]
        )
        self.assertEqual(code, 0, out + err)
        self.assertIn("up to date", out.lower())

        # MCP entry missing => drift exit 2.
        code, out, err = self.run_main(["--harnesses", "claude", "--check"])
        self.assertEqual(code, 2, out + err)
        self.assertIn("mcp", out.lower())

        code, out, err = self.run_main(
            ["--harnesses", "claude", "--sync-mcp"]
        )
        self.assertEqual(code, 0, out + err)
        code, out, err = self.run_main(["--harnesses", "claude", "--check"])
        self.assertEqual(code, 0, out + err)

        # Modify source: check reports drift, dry-run previews without write.
        dst = self.claude_root / "skills" / "alpha"
        (self.source / "alpha" / "SKILL.md").write_text(
            "changed\n", encoding="utf-8"
        )
        before_dst = (dst / "SKILL.md").read_text()
        before_manifest = self.manifest_file.read_text(encoding="utf-8")

        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp", "--check"]
        )
        self.assertEqual(code, 2, out + err)
        self.assertIn("drift", out.lower())
        self.assertEqual((dst / "SKILL.md").read_text(), before_dst)
        self.assertEqual(
            self.manifest_file.read_text(encoding="utf-8"), before_manifest
        )

        code, out, err = self.run_main(
            ["--harnesses", "claude", "--no-mcp", "--dry-run"]
        )
        self.assertEqual(code, 0, out + err)
        self.assertIn("WOULD-UPDATE", out)
        self.assertEqual((dst / "SKILL.md").read_text(), before_dst)
        self.assertEqual(
            self.manifest_file.read_text(encoding="utf-8"), before_manifest
        )

    # -- 5. TOML subtable-safe merge & JSONC safety ----------------------

    def test_sync_mcp_toml_replaces_subtables_preserves_siblings(self):
        config = self.codex_root / "config.toml"
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text(
            """# top comment
model = "gpt"

[mcp_servers.opencode]
url = "http://old.example/mcp"
bearer_token_env_var = "OLD_TOKEN"

[mcp_servers.opencode.env]
FOO = "bar"

[mcp_servers."opencode".headers]
Authorization = "Bearer old"

[mcp_servers.other]
command = "other-cmd"
args = ["--x"]

[other_section]
key = "value"
""",
            encoding="utf-8",
        )
        entry = {
            "url": "http://127.0.0.1:9999/mcp",
            "bearer_token_env_var": "OPENCODE_MCP_TOKEN",
        }
        action = sync.sync_mcp_toml(config, "opencode", entry)
        self.assertEqual(action, "updated")

        text = config.read_text(encoding="utf-8")
        if tomllib is not None:
            parsed = tomllib.loads(text)
            self.assertEqual(parsed["mcp_servers"]["opencode"], entry)
            self.assertNotIn("env", parsed["mcp_servers"]["opencode"])
            self.assertEqual(
                parsed["mcp_servers"]["other"],
                {"command": "other-cmd", "args": ["--x"]},
            )
            self.assertEqual(parsed["other_section"], {"key": "value"})
            self.assertEqual(parsed["model"], "gpt")
            self.assertEqual(
                parsed["mcp_servers"]["opencode"]["bearer_token_env_var"],
                "OPENCODE_MCP_TOKEN",
            )
        self.assertNotIn("FOO", text)
        self.assertNotIn("OLD_TOKEN", text)
        self.assertNotIn("Authorization", text)
        self.assertFalse(
            (config.parent / sync.LOCK_FILENAME).exists()
        )
        # Idempotent second run.
        self.assertEqual(
            sync.sync_mcp_toml(config, "opencode", entry), "up-to-date"
        )

    def test_sync_mcp_toml_rejects_dotted_and_inline_opencode(self):
        if tomllib is None:
            self.skipTest("tomllib is required")
        config = self.codex_root / "config.toml"
        config.parent.mkdir(parents=True, exist_ok=True)
        dotted_original = (
            "[mcp_servers]\n"
            'opencode.url = "http://old.example/mcp"\n'
            'opencode.bearer_token_env_var = "OLD_TOKEN"\n'
        )
        config.write_text(dotted_original, encoding="utf-8")
        with self.assertRaises(ValueError) as ctx:
            sync.sync_mcp_toml(
                config, "opencode", {"url": "http://new.example/mcp"}
            )
        message = str(ctx.exception)
        self.assertIn("[mcp_servers.opencode]", message)
        self.assertTrue(
            "dotted" in message.lower() or "inline" in message.lower()
        )
        self.assertEqual(config.read_text(encoding="utf-8"), dotted_original)

        inline = self.codex_root / "inline.toml"
        inline_original = (
            "[mcp_servers]\n"
            'opencode = { url = "http://old.example/mcp" }\n'
        )
        inline.write_text(inline_original, encoding="utf-8")
        with self.assertRaises(ValueError) as ctx2:
            sync.sync_mcp_toml(
                inline, "opencode", {"url": "http://new.example/mcp"}
            )
        self.assertIn("[mcp_servers.opencode]", str(ctx2.exception))
        self.assertEqual(inline.read_text(encoding="utf-8"), inline_original)

    def test_lockfile_uses_state_locks_dir_not_target_parent(self):
        config = self.claude_root / ".claude.json"
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text("{}\n", encoding="utf-8")
        target = config.resolve()
        key = hashlib.sha256(
            str(target).encode("utf-8", "surrogateescape")
        ).hexdigest()[:16]
        expected_lock = self.state_dir / "opencode" / "locks" / f"{key}.lock"
        self.assertFalse(expected_lock.exists())

        with sync.file_lock(target) as lock_path:
            self.assertEqual(Path(lock_path), expected_lock)
            self.assertTrue(expected_lock.is_file())
            self.assertFalse((config.parent / sync.LOCK_FILENAME).exists())
            with self.assertRaises(TimeoutError):
                with sync.file_lock(target, timeout=0.1):
                    pass

        self.assertFalse((config.parent / sync.LOCK_FILENAME).exists())
        self.assertFalse(
            (config.parent.parent / sync.LOCK_FILENAME).exists()
        )
        sync.sync_mcp_json(config, "opencode", {"command": "node"})
        self.assertFalse((config.parent / sync.LOCK_FILENAME).exists())
        self.assertFalse(
            (config.parent.parent / sync.LOCK_FILENAME).exists()
        )
        self.assertTrue(expected_lock.is_file())

    def test_sync_mcp_toml_refuses_invalid_existing_toml(self):
        config = self.codex_root / "config.toml"
        config.parent.mkdir(parents=True, exist_ok=True)
        original = "this is = [not valid toml\n"
        config.write_text(original, encoding="utf-8")
        with self.assertRaises(ValueError):
            sync.sync_mcp_toml(config, "opencode", {"url": "http://x/mcp"})
        self.assertEqual(config.read_text(encoding="utf-8"), original)

    def test_sync_mcp_json_reports_jsonc_error_without_corrupting(self):
        config = self.claude_root / ".claude.json"
        config.parent.mkdir(parents=True, exist_ok=True)
        original = (
            "{\n"
            "  // JSONC comment\n"
            '  "mcpServers": {}\n'
            "}\n"
        )
        config.write_text(original, encoding="utf-8")
        with self.assertRaises(ValueError) as ctx:
            sync.sync_mcp_json(config, "opencode", {"command": "node"})
        self.assertIn("JSONC", str(ctx.exception))
        self.assertEqual(config.read_text(encoding="utf-8"), original)
        self.assertFalse((config.parent / sync.LOCK_FILENAME).exists())

    def test_sync_mcp_json_preserves_key_order_and_creates_lock_cleanup(self):
        config = self.claude_root / ".claude.json"
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text(
            '{\n  "zeta": 1,\n  "alpha": 2,\n  "mcpServers": {\n'
            '    "other": {"command": "keep"}\n  }\n}\n',
            encoding="utf-8",
        )
        action = sync.sync_mcp_json(
            config, "opencode", {"type": "stdio", "command": "node"}
        )
        self.assertEqual(action, "created")
        data = json.loads(config.read_text(encoding="utf-8"))
        self.assertEqual(list(data.keys()), ["zeta", "alpha", "mcpServers"])
        self.assertEqual(
            data["mcpServers"]["other"], {"command": "keep"}
        )
        self.assertEqual(
            data["mcpServers"]["opencode"],
            {"type": "stdio", "command": "node"},
        )
        self.assertFalse((config.parent / sync.LOCK_FILENAME).exists())

    # -- 6. Cursor support ------------------------------------------------

    def test_cursor_harness_target_and_selection(self):
        self.make_skill("alpha")
        harnesses = sync.harness_targets(self.home)
        by_key = {harness.key: harness for harness in harnesses}
        self.assertIn("cursor", by_key)
        cursor = by_key["cursor"]
        self.assertEqual(cursor.label, "Cursor")
        self.assertEqual(cursor.skills_dir, self.cursor_root / "skills")
        self.assertEqual(cursor.mcp_config, self.cursor_root / "mcp.json")
        self.assertEqual(cursor.mcp_format, "json")

        # No harness roots exist -> select core harnesses (keep Cursor opt-in).
        self.assertEqual(
            sync.initial_selection(harnesses),
            [h.key != "cursor" for h in harnesses],
        )
        # Only Claude root exists -> Cursor is not pre-selected.
        self.claude_root.mkdir()
        selection = sync.initial_selection(harnesses)
        selected = dict(
            zip([h.key for h in harnesses], selection)
        )
        self.assertTrue(selected["claude"])
        self.assertFalse(selected["cursor"])

        # Explicit selection of Cursor syncs only Cursor.
        code, out, err = self.run_main(
            ["--harnesses", "cursor", "--no-mcp"]
        )
        self.assertEqual(code, 0, out + err)
        dst = self.cursor_root / "skills" / "alpha"
        self.assertTrue((dst / "SKILL.md").is_file())
        self.assertFalse((self.claude_root / "skills" / "alpha").exists())

        code, out, err = self.run_main(
            ["--sync-mcp", "--harnesses", "cursor"]
        )
        self.assertEqual(code, 0, out + err)
        data = json.loads(
            (self.cursor_root / "mcp.json").read_text(encoding="utf-8")
        )
        self.assertIn("opencode", data["mcpServers"])

    # -- 7. Doctor diagnostics -------------------------------------------

    def test_doctor_healthy_mock_server(self):
        server, port = self.start_health_server()
        url = f"http://127.0.0.1:{port}/mcp"
        self.write_state(url, "live-secret", os.getpid())

        self.claude_root.mkdir(parents=True, exist_ok=True)
        (self.claude_root / ".claude.json").write_text(
            json.dumps(
                {
                    "mcpServers": {
                        "opencode": {
                            "type": "http",
                            "url": url,
                            "headers": {
                                "Authorization": "Bearer live-secret"
                            },
                        }
                    }
                }
            ),
            encoding="utf-8",
        )
        self.codex_root.mkdir(parents=True, exist_ok=True)
        (self.codex_root / "config.toml").write_text(
            "[mcp_servers.opencode]\n"
            f'url = "{url}"\n'
            'bearer_token_env_var = "OPENCODE_MCP_TOKEN"\n',
            encoding="utf-8",
        )
        os.environ["OPENCODE_MCP_TOKEN"] = "live-secret"

        code, out, err = self.run_main(["--doctor"])
        self.assertEqual(code, 0, out + err)
        self.assertIn("health probe", out)
        self.assertIn("HTTP 200", out)
        self.assertIn("is alive", out)
        self.assertIn("configured as http", out)
        self.assertIn("Summary: healthy", out)

    def test_doctor_skips_uninstalled_default_harnesses(self):
        server, port = self.start_health_server()
        url = f"http://127.0.0.1:{port}/mcp"
        self.write_state(url, "live-secret", os.getpid())
        self.claude_root.mkdir(parents=True, exist_ok=True)
        (self.claude_root / ".claude.json").write_text(
            json.dumps(
                {
                    "mcpServers": {
                        "opencode": {
                            "type": "http",
                            "url": url,
                            "headers": {
                                "Authorization": "Bearer live-secret"
                            },
                        }
                    }
                }
            ),
            encoding="utf-8",
        )
        self.make_skill("alpha")

        code, out, err = self.run_main(["--doctor"])
        self.assertEqual(code, 0, out + err)
        self.assertIn("[info] cursor: not installed (skipped)", out)
        self.assertIn("[info] codex: not installed (skipped)", out)
        self.assertIn("[info] antigravity: not installed (skipped)", out)
        self.assertNotIn("cursor: opencode MCP entry is missing", out)
        self.assertNotIn("cursor/alpha", out)
        self.assertIn("claude/alpha", out)

        # Explicit --harnesses filter still inspects the requested harness.
        code, out, err = self.run_main(
            ["--doctor", "--harnesses", "cursor"]
        )
        self.assertEqual(code, 0, out + err)
        self.assertNotIn("[info] cursor: not installed (skipped)", out)
        self.assertIn("cursor: opencode MCP entry is missing", out)

    def test_doctor_detects_dead_pid_and_unreachable_daemon(self):
        proc = subprocess.Popen([sys.executable, "-c", "pass"])
        proc.wait()
        dead_pid = proc.pid

        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        unused_port = sock.getsockname()[1]
        sock.close()

        self.write_state(
            f"http://127.0.0.1:{unused_port}/mcp", "live-secret", dead_pid
        )
        code, out, err = self.run_main(["--doctor"])
        self.assertEqual(code, 1, out + err)
        self.assertIn("not running", out)
        self.assertIn("health probe", out)
        self.assertIn("failed", out)
        self.assertIn("Summary: unhealthy", out)

    def test_doctor_detects_http_token_drift_read_only(self):
        server, port = self.start_health_server()
        url = f"http://127.0.0.1:{port}/mcp"
        self.write_state(url, "new-token", os.getpid())

        self.claude_root.mkdir(parents=True, exist_ok=True)
        config = self.claude_root / ".claude.json"
        original = json.dumps(
            {
                "mcpServers": {
                    "opencode": {
                        "type": "http",
                        "url": url,
                        "headers": {
                            "Authorization": "Bearer old-token"
                        },
                    }
                }
            },
            indent=2,
        )
        config.write_text(original, encoding="utf-8")

        code, out, err = self.run_main(["--doctor"])
        self.assertEqual(code, 1, out + err)
        self.assertIn("token drift", out.lower())
        self.assertEqual(config.read_text(encoding="utf-8"), original)
        self.assertIn("Summary: unhealthy", out)

    def test_doctor_detects_missing_codex_token_env(self):
        server, port = self.start_health_server()
        url = f"http://127.0.0.1:{port}/mcp"
        self.write_state(url, "live-secret", os.getpid())

        self.codex_root.mkdir(parents=True, exist_ok=True)
        config = self.codex_root / "config.toml"
        original = (
            "[mcp_servers.opencode]\n"
            f'url = "{url}"\n'
            'bearer_token_env_var = "OPENCODE_MCP_TOKEN"\n'
        )
        config.write_text(original, encoding="utf-8")
        os.environ.pop("OPENCODE_MCP_TOKEN", None)

        code, out, err = self.run_main(["--doctor"])
        self.assertEqual(code, 1, out + err)
        self.assertIn("OPENCODE_MCP_TOKEN", out)
        self.assertIn("stdio", out)
        self.assertEqual(config.read_text(encoding="utf-8"), original)

        # Exporting the matching token makes it healthy.
        os.environ["OPENCODE_MCP_TOKEN"] = "live-secret"
        code, out, err = self.run_main(["--doctor"])
        self.assertEqual(code, 0, out + err)
        self.assertIn("Summary: healthy", out)


if __name__ == "__main__":
    unittest.main()
