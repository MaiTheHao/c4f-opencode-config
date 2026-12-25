import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS_DIR = Path(__file__).resolve().parents[3] / "skills" / "c4f-update" / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

import c4f_update  # noqa: E402


LEGACY_OVERRIDE = Path("plugins/model-insights/model_insights.override.json")
CANONICAL_OVERRIDE = Path(
    "plugins/c4f-plugin/src/modules/model-insights/model_insights.override.json"
)


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name)

    def tearDown(self):
        self.temp_dir.cleanup()

    def _legacy(self, root=None):
        return (root or self.root) / LEGACY_OVERRIDE

    def _canonical(self, root=None):
        return (root or self.root) / CANONICAL_OVERRIDE

    def test_missing_legacy_is_noop(self):
        lines = c4f_update.migrate_model_insights_override(self.root)
        self.assertEqual(lines, [])
        self.assertFalse(self._canonical().exists())

    def test_copy_preserves_bytes_leaves_legacy_and_reports(self):
        legacy = self._legacy()
        legacy.parent.mkdir(parents=True, exist_ok=True)
        payload = b'{"schemaVersion":2,"recommendations":[]}\n'
        legacy.write_bytes(payload)

        lines = c4f_update.migrate_model_insights_override(self.root)

        canonical = self._canonical()
        self.assertTrue(canonical.is_file())
        self.assertEqual(canonical.read_bytes(), payload)
        self.assertTrue(legacy.is_file(), "legacy copy must be left in place")
        self.assertEqual(legacy.read_bytes(), payload)
        self.assertTrue(any("migrate" in line and "model_insights.override.json -> plugins/c4f-plugin/src/modules/model-insights/" in line for line in lines))
        self.assertTrue(any("legacy copy kept" in line for line in lines))
        leftovers = [p for p in canonical.parent.iterdir() if p.name.endswith(".tmp")]
        self.assertEqual(leftovers, [])

    def test_equal_destination_is_reported_without_rewrite(self):
        legacy = self._legacy()
        canonical = self._canonical()
        legacy.parent.mkdir(parents=True, exist_ok=True)
        canonical.parent.mkdir(parents=True, exist_ok=True)
        payload = b'{"schemaVersion":2,"recommendations":[{"providerID":"p","id":"m","triggers":["tests"]}]}'
        legacy.write_bytes(payload)
        canonical.write_bytes(payload)

        lines = c4f_update.migrate_model_insights_override(self.root)

        self.assertEqual(lines, ["migrate    override already canonical (legacy copy kept)"])
        self.assertEqual(canonical.read_bytes(), payload)
        self.assertEqual(legacy.read_bytes(), payload)

    def test_conflict_never_overwrites_destination(self):
        legacy = self._legacy()
        canonical = self._canonical()
        legacy.parent.mkdir(parents=True, exist_ok=True)
        canonical.parent.mkdir(parents=True, exist_ok=True)
        legacy.write_bytes(b"legacy-bytes")
        canonical.write_bytes(b"canonical-bytes")

        lines = c4f_update.migrate_model_insights_override(self.root)

        self.assertEqual(len(lines), 1)
        self.assertIn(
            "CONFLICT: both legacy and canonical override exist; kept both — reconcile manually",
            lines[0],
        )
        self.assertEqual(canonical.read_bytes(), b"canonical-bytes")
        self.assertEqual(legacy.read_bytes(), b"legacy-bytes")

    def test_copy_failure_returns_line_and_does_not_raise(self):
        legacy = self._legacy()
        legacy.parent.mkdir(parents=True, exist_ok=True)
        legacy.write_bytes(b"legacy-bytes")
        with mock.patch.object(c4f_update.os, "replace", side_effect=OSError("disk full")):
            lines = c4f_update.migrate_model_insights_override(self.root)
        self.assertTrue(lines)
        self.assertIn("could not copy override", lines[0])
        self.assertFalse(self._canonical().exists())
        self.assertTrue(legacy.is_file())

    def test_main_install_triggers_migration_only_for_main_role(self):
        main_root = self.root / "main"
        skills_root = self.root / "skills"
        for root in (main_root, skills_root):
            legacy = self._legacy(root)
            legacy.parent.mkdir(parents=True, exist_ok=True)
            legacy.write_bytes(b'{"schemaVersion":2,"recommendations":[]}')

        main_target = c4f_update.Target("c4f-opencode-config", main_root, None, "master", "main")
        skills_target = c4f_update.Target("c4f-agent-skills", skills_root, None, "master", "skills")

        def fake_collect(target, do_fetch=True):
            return c4f_update.Snapshot(
                target=target,
                is_repo=True,
                branch="master",
                head="abc123",
                verdict="up-to-date",
            )

        with mock.patch.object(c4f_update, "_path_state", return_value=(True, "repo")), \
                mock.patch.object(c4f_update, "collect", side_effect=fake_collect):
            main_code, main_lines = c4f_update._install_one(main_target, deps=False, config=False, changed_repos=set())
            skills_code, skills_lines = c4f_update._install_one(skills_target, deps=False, config=False, changed_repos=set())

        self.assertEqual(main_code, c4f_update.EXIT_OK)
        self.assertTrue(any("migrate" in line for line in main_lines), main_lines)
        self.assertTrue(self._canonical(main_root).is_file())

        self.assertEqual(skills_code, c4f_update.EXIT_OK)
        self.assertFalse(any("migrate" in line for line in skills_lines), skills_lines)
        self.assertFalse(self._canonical(skills_root).exists())

    def test_pull_success_triggers_migration_and_never_fails_install(self):
        root = self.root / "repo"
        legacy = self._legacy(root)
        legacy.parent.mkdir(parents=True, exist_ok=True)
        legacy.write_bytes(b"legacy-bytes")
        target = c4f_update.Target("c4f-opencode-config", root, None, "master", "main")

        def fake_collect(target, do_fetch=True):
            return c4f_update.Snapshot(
                target=target,
                is_repo=True,
                branch="master",
                head="aaa111",
                verdict="ready",
            )

        def fake_git(repo, *args, **kwargs):
            if args[:1] == ("pull",):
                return 0, "", ""
            if args[:2] == ("rev-parse", "--short"):
                return 0, "bbb222", ""
            if args[:2] == ("rev-list", "--count"):
                return 0, "1", ""
            if args[:2] == ("diff", "--name-only"):
                return 0, "", ""
            return 0, "", ""

        changed = set()
        with mock.patch.object(c4f_update, "_path_state", return_value=(True, "repo")), \
                mock.patch.object(c4f_update, "collect", side_effect=fake_collect), \
                mock.patch.object(c4f_update, "git", side_effect=fake_git):
            code, lines = c4f_update._install_one(target, deps=False, config=False, changed_repos=changed)
        self.assertEqual(code, c4f_update.EXIT_OK)
        self.assertIn("c4f-opencode-config", changed)
        self.assertTrue(any("migrate" in line for line in lines), lines)
        self.assertTrue(self._canonical(root).is_file())

        # Migration failures are reported but never change the install result.
        root2 = self.root / "repo2"
        legacy2 = self._legacy(root2)
        legacy2.parent.mkdir(parents=True, exist_ok=True)
        legacy2.write_bytes(b"legacy-bytes")
        target2 = c4f_update.Target("c4f-opencode-config", root2, None, "master", "main")

        def fake_collect_up_to_date(target, do_fetch=True):
            return c4f_update.Snapshot(
                target=target,
                is_repo=True,
                branch="master",
                head="ccc333",
                verdict="up-to-date",
            )

        with mock.patch.object(c4f_update, "_path_state", return_value=(True, "repo")), \
                mock.patch.object(c4f_update, "collect", side_effect=fake_collect_up_to_date), \
                mock.patch.object(c4f_update, "migrate_model_insights_override", side_effect=RuntimeError("boom")):
            code2, lines2 = c4f_update._install_one(target2, deps=False, config=False, changed_repos=set())
        self.assertEqual(code2, c4f_update.EXIT_OK)
        self.assertTrue(any("migrate    skipped (boom)" in line for line in lines2), lines2)


class UpdateCacheTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.cache_root = Path(self.temp_dir.name) / "cache"
        self.env = mock.patch.dict(os.environ, {"XDG_CACHE_HOME": str(self.cache_root)})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.temp_dir.cleanup()

    def _target(self, name="c4f-opencode-config"):
        return c4f_update.Target(name, Path("/tmp/repo"), None, "master", "main")

    def _write_state(self, path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data), encoding="utf-8")

    def test_canonical_state_paths(self):
        self.assertEqual(c4f_update.update_state_file().name, "c4f-update-check-state.json")
        self.assertEqual(c4f_update.legacy_update_state_file().name, "c4f-update-state.json")
        self.assertEqual(c4f_update.update_state_file().parent, self.cache_root / "opencode")

    def test_xdg_cache_home_expands_tilde(self):
        home = Path(self.temp_dir.name) / "home"
        home.mkdir(parents=True, exist_ok=True)
        with mock.patch.dict(os.environ, {"HOME": str(home), "XDG_CACHE_HOME": "~/custom-cache"}):
            path = c4f_update.update_state_file()
        self.assertEqual(path, home / "custom-cache" / "opencode" / "c4f-update-check-state.json")

    def test_legacy_cache_is_read_and_canonical_written_with_checked_at(self):
        legacy = c4f_update.legacy_update_state_file()
        canonical = c4f_update.update_state_file()
        original = {
            "version": 1,
            "checkedAt": 111,
            "repos": [
                {"name": "c4f-opencode-config", "state": "behind", "behind": 1},
                {"name": "c4f-agent-skills", "state": "up-to-date", "behind": 0},
            ],
        }
        self._write_state(legacy, original)

        before = int(time.time() * 1000)
        message = c4f_update.forget_update_cache([self._target()])
        after = int(time.time() * 1000)

        self.assertEqual(message, "dropped c4f-opencode-config — next refresh re-probes")
        self.assertNotIn("next OpenCode start", message)
        self.assertTrue(canonical.is_file(), "canonical state file must be written")
        written = json.loads(canonical.read_text("utf-8"))
        self.assertEqual(written["version"], 1)
        self.assertEqual([repo["name"] for repo in written["repos"]], ["c4f-agent-skills"])
        self.assertGreaterEqual(written["checkedAt"], before)
        self.assertLessEqual(written["checkedAt"], after)
        self.assertNotEqual(written["checkedAt"], 111)
        # Legacy file is left untouched.
        self.assertEqual(json.loads(legacy.read_text("utf-8")), original)

    def test_canonical_cache_preferred_and_no_change_returns_none(self):
        canonical = c4f_update.update_state_file()
        legacy = c4f_update.legacy_update_state_file()
        self._write_state(canonical, {
            "version": 1,
            "checkedAt": 500,
            "repos": [{"name": "c4f-opencode-config", "state": "behind"}],
        })
        self._write_state(legacy, {
            "version": 1,
            "checkedAt": 100,
            "repos": [{"name": "c4f-agent-skills", "state": "behind"}],
        })

        # No matching repo -> None and nothing rewritten.
        self.assertIsNone(c4f_update.forget_update_cache([self._target("other-repo")]))
        self.assertEqual(json.loads(canonical.read_text("utf-8"))["checkedAt"], 500)

        message = c4f_update.forget_update_cache([self._target()])
        self.assertEqual(message, "dropped c4f-opencode-config — next refresh re-probes")
        written = json.loads(canonical.read_text("utf-8"))
        self.assertEqual(written["repos"], [])
        self.assertGreater(written["checkedAt"], 500)

    def test_invalid_or_foreign_state_is_ignored(self):
        canonical = c4f_update.update_state_file()
        self._write_state(canonical, {"version": 99, "checkedAt": 1, "repos": []})
        self.assertIsNone(c4f_update.forget_update_cache([self._target()]))


if __name__ == "__main__":
    unittest.main()
