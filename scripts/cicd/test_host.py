"""Offline updater fault injection; no systemd/AWS/Discord calls."""
import io
import json
from pathlib import Path
import sqlite3
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import host


class HostTests(unittest.TestCase):
    def test_retention_and_dangling_recovery_fences_also_block_deploy(self):
        with tempfile.TemporaryDirectory() as tmp:
            state, maintenance = Path(tmp) / "state", Path(tmp) / "maintenance"
            state.mkdir()
            maintenance.mkdir()
            with patch.object(host, "STATE", state), patch.object(host, "MAINTENANCE", maintenance):
                host.require_no_recovery()
                for parent, name in ((state, "pending.json"), (state, "retention-pending.json"),
                                     (maintenance, ".maintenance"), (maintenance, ".restore-pending")):
                    fence = parent / name
                    fence.symlink_to(parent / "unresolved-missing-target")
                    with self.assertRaisesRegex(ValueError, "reconciled"):
                        host.require_no_recovery()
                    self.assertTrue(fence.is_symlink())
                    fence.unlink()

    def test_complete_artifact_shape_extracts_all_packaged_roots(self):
        files = json.loads((Path(__file__).parent / "artifact-shape.fixture.json").read_text())
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / "artifact.tar.gz"
            with tarfile.open(archive, "w:gz") as tar:
                m = tarfile.TarInfo(".")
                m.type = tarfile.DIRTYPE
                tar.addfile(m)
                for path in files:
                    payload = ("fixture:" + path).encode()
                    m = tarfile.TarInfo("./" + path)
                    m.size = len(payload)
                    m.mode = 0o755 if path == ".runner-build/bridge" else 0o644
                    tar.addfile(m, io.BytesIO(payload))
                m = tarfile.TarInfo("./node_modules/.bin/tool")
                m.type, m.linkname = tarfile.SYMTYPE, "../pkg/index.js"
                tar.addfile(m)
            output = Path(tmp) / "out"
            host.safe_extract(archive, output)
            for path in files:
                self.assertEqual((output / path).read_bytes(), ("fixture:" + path).encode())
            self.assertEqual((output / "node_modules/.bin/tool").read_bytes(), b"fixture:node_modules/pkg/index.js")
            self.assertEqual((output / ".runner-build/bridge").stat().st_mode & 0o777, 0o755)

    def test_archive_rejects_traversal_links_special_and_expansion(self):
        for name, kind, link, size in (("../escape", "file", "", 0),
                                       ("server/link", "link", "/etc/passwd", 0),
                                       ("server/link", "link", "../../escape", 0),
                                       ("server/fifo", "fifo", "", 0),
                                       (".data/private", "file", "", 0),
                                       ("server/huge", "file", "", 1024**3 + 1)):
            with self.subTest(name=name, link=link), tempfile.TemporaryDirectory() as tmp:
                archive = Path(tmp) / "artifact.tar.gz"
                with tarfile.open(archive, "w:gz") as tar:
                    m = tarfile.TarInfo(name)
                    m.size = size
                    if kind == "link":
                        m.type, m.linkname = tarfile.SYMTYPE, link
                    elif kind == "fifo":
                        m.type = tarfile.FIFOTYPE
                    tar.addfile(m)  # headers only; rejected before extraction
                with self.assertRaises((ValueError, tarfile.ReadError)):
                    host.safe_extract(archive, Path(tmp) / "out")

    def test_extract_keeps_in_release_dependency_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / "artifact.tar.gz"
            with tarfile.open(archive, "w:gz") as tar:
                m = tarfile.TarInfo("node_modules/pkg/index.js")
                m.size = 4
                tar.addfile(m, io.BytesIO(b"code"))
                m = tarfile.TarInfo("node_modules/.bin/tool")
                m.type, m.linkname = tarfile.SYMTYPE, "../pkg/index.js"
                tar.addfile(m)
            host.safe_extract(archive, Path(tmp) / "out")
            self.assertEqual((Path(tmp) / "out/node_modules/.bin/tool").read_bytes(), b"code")

    def test_compatibility_requires_separate_schema_security_migration(self):
        manifest = {"version": 1, "sha": "a" * 40, "platform": "linux-x64", "node": "v22.21.1", "compatibility": {"schema": "b" * 64, "security": "c" * 64}}
        host.compatible(manifest, {**manifest, "sha": "d" * 40})
        for key in ("schema", "security"):
            candidate = {**manifest, "compatibility": {**manifest["compatibility"], key: "e" * 64}}
            with self.assertRaisesRegex(ValueError, "separate reviewed"):
                host.compatible(manifest, candidate)

    def test_snapshots_all_sqlite_without_restoring_or_modifying_live_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp) / "data"
            data.mkdir()
            db = data / "control.sqlite"
            with sqlite3.connect(db) as connection:
                connection.executescript("CREATE TABLE user_data(value); INSERT INTO user_data VALUES('keep');")
            host.backup_sqlite([data], Path(tmp) / "snapshot")
            for p in (db, Path(tmp) / "snapshot/data/control.sqlite"):
                with sqlite3.connect(p) as connection:
                    self.assertEqual(connection.execute("SELECT value FROM user_data").fetchone()[0], "keep")
            self.assertEqual((Path(tmp) / "snapshot/data/control.sqlite").stat().st_mode & 0o777, 0o600)

    def scenario(self, health, stop=None):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        maintenance, state = root / "maintenance", root / "state"
        maintenance.mkdir()
        state.mkdir()
        previous, release = root / ("a" * 40), root / ("b" * 40)
        previous.mkdir()
        release.mkdir()
        for directory in (previous, release):
            (directory / "release.json").write_text(json.dumps({"compatibility": {"schema": "d" * 64, "security": "e" * 64}}))
        link = root / "current"
        link.symlink_to(previous)
        calls = []
        patches = [patch.object(host, "STATE", state), patch.object(host, "ROOT", link), patch.object(host, "MAINTENANCE", maintenance),
                   patch.object(host, "backup_sqlite", side_effect=lambda *args: calls.append("snapshot")),
                   patch.object(host, "stop_writers", side_effect=stop or (lambda: calls.append("stop"))),
                   patch.object(host, "start_services", side_effect=lambda: calls.append("start")),
                   patch.object(host, "wait_healthy", side_effect=health)]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        return previous, release, link, state, maintenance, calls

    def test_healthy_switch_is_atomic_and_records_receipt(self):
        previous, release, link, state, maintenance, calls = self.scenario([None])
        host.activate(previous, release, release.name, "c" * 64)
        self.assertEqual(link.resolve(), release)
        self.assertEqual(calls, ["stop", "snapshot", "start"])
        self.assertFalse((maintenance / ".maintenance").exists())
        self.assertFalse((state / "pending.json").exists())
        self.assertEqual(json.loads((state / (release.name + "-receipt.json")).read_text())["phase"], "healthy")

    def test_health_failure_restores_only_previous_code(self):
        previous, release, link, state, maintenance, calls = self.scenario([RuntimeError("unhealthy"), None])
        with self.assertRaisesRegex(RuntimeError, "previous code restored"):
            host.activate(previous, release, release.name, "c" * 64)
        self.assertEqual(link.resolve(), previous)
        self.assertEqual(calls.count("snapshot"), 1)
        self.assertFalse((maintenance / ".maintenance").exists())

    def test_failed_rollback_stays_fenced_with_pending_receipt(self):
        previous, release, link, state, maintenance, calls = self.scenario([RuntimeError("unhealthy"), RuntimeError("old unhealthy")])
        with self.assertRaisesRegex(RuntimeError, "Rollback uncertain"):
            host.activate(previous, release, release.name, "c" * 64)
        self.assertTrue((maintenance / ".maintenance").exists())
        self.assertTrue((maintenance / ".restore-pending").exists())
        self.assertEqual(json.loads((state / "pending.json").read_text())["phase"], "rollback-uncertain")

    def test_unclean_stop_never_switches_or_removes_fence(self):
        previous, release, link, state, maintenance, calls = self.scenario([], stop=RuntimeError("unclean"))
        with self.assertRaisesRegex(RuntimeError, "unclean"):
            host.activate(previous, release, release.name, "c" * 64)
        self.assertEqual(link.resolve(), previous)
        self.assertTrue((maintenance / ".maintenance").exists())
        self.assertTrue((state / "pending.json").exists())
        self.assertNotIn("snapshot", calls)


if __name__ == "__main__":
    unittest.main()
