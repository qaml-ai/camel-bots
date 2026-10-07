"""Root-retention semantics using only local temporary fixtures and fake writers."""
import json
import fcntl
import os
from pathlib import Path
import shutil
from collections import namedtuple
import tempfile
import unittest
from unittest.mock import patch
import camel_bots_retention as retention


class RetentionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.releases = self.base / "code"
        self.state = self.base / "state"
        self.maintenance = self.base / "maintenance"
        for directory in (self.releases, self.state, self.maintenance):
            directory.mkdir(mode=0o700)
        self.root = self.base / "current"
        self.now = 2000000000
        self.fingerprint = {"schema": "a" * 64, "security": "b" * 64}
        patcher = patch.object(retention, "ROOT_UID", os.getuid())
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(patch.stopall)
        self.stopped = lambda: None

    def add(self, number, phase="healthy", age_days=10, compatible=True):
        sha = f"{number:040x}"
        directory = self.releases / sha
        directory.mkdir()
        values = self.fingerprint if compatible else {"schema": "c" * 64, "security": "b" * 64}
        (directory / "release.json").write_text(json.dumps({"sha": sha, "compatibility": values}))
        (directory / "code.js").write_text("trusted code")
        snapshot = self.state / (sha + "-sqlite")
        snapshot.mkdir(mode=0o700)
        (snapshot / "fixture.sqlite").write_text("private snapshot fixture")
        receipt = {"sha": sha, "previous": f"{max(number - 1, 0):040x}", "phase": phase,
                   "compatibility": values, "checksum": "d" * 64,
                   "completedAtUnixSeconds": self.now - age_days * 86400 + number}
        self.receipt(sha, receipt)
        return sha

    def receipt(self, sha, value):
        (self.state / (sha + "-receipt.json")).write_text(json.dumps(value))

    def fixture(self):
        shas = [self.add(number) for number in range(1, 7)]
        self.root.symlink_to(self.releases / shas[-1])
        return shas

    def plan(self, **kwargs):
        return retention.plan(self.root, self.releases, self.state, now=self.now, **kwargs)

    def clean(self):
        with patch.object(retention.os, "geteuid", return_value=0):
            return retention.cleanup(self.root, self.releases, self.state, self.maintenance,
                                     stopped=self.stopped, now=self.now)

    def test_capacity_warning_and_hard_guard_include_snapshot_filesystem(self):
        usage = namedtuple("usage", "total used free")
        for free, warning, admitted in [(9 * retention.GIB, False, True),
                                        (6 * retention.GIB, True, True),
                                        (4 * retention.GIB, True, True),
                                        (3 * retention.GIB, True, False)]:
            result = retention.capacity(self.releases, self.state,
                disk_usage=lambda p: usage(20 * retention.GIB, 0, free if p == self.state else 10 * retention.GIB))
            self.assertEqual((result["warning"], result["admissionAllowed"]), (warning, admitted))
        with patch.object(retention, "capacity", return_value={"admissionAllowed": False}):
            with self.assertRaisesRegex(ValueError, "4 GiB"):
                retention.assert_capacity(self.releases, self.state)

    def test_plan_preserves_current_and_two_certified_predecessors_and_three_snapshots(self):
        shas = self.fixture()
        selection = self.plan()
        self.assertEqual(selection["protectedCode"], shas[-3:])
        self.assertEqual([item["name"] for item in selection["codeCandidates"]], shas[:3])
        self.assertEqual([item["name"] for item in selection["snapshotCandidates"]], [s + "-sqlite" for s in shas[:3]])
        self.assertTrue(all((self.releases / s).exists() for s in shas))

    def test_successful_cleanup_never_touches_tenant_data_or_receipts(self):
        shas = self.fixture()
        tenant = self.base / "tenant"
        tenant.mkdir()
        (tenant / "user.sqlite").write_text("keep user data")
        result = self.clean()
        self.assertEqual(result["deletedCode"], shas[:3])
        for sha in shas[-3:]:
            self.assertTrue((self.releases / sha).exists())
            self.assertTrue((self.state / (sha + "-sqlite")).exists())
        self.assertTrue(all((self.state / (s + "-receipt.json")).exists() for s in shas))
        self.assertEqual((tenant / "user.sqlite").read_text(), "keep user data")
        self.assertFalse((self.state / "retention-pending.json").exists())
        self.assertFalse((self.maintenance / ".maintenance").exists())

    def test_unknown_incompatible_rollback_and_fresh_material_is_retained(self):
        shas = self.fixture()
        for phase in ("rollback-uncertain", "rolled-back-healthy", "legacy"):
            sha = self.add(10 + len(list(self.releases.iterdir())), phase=phase)
            self.assertNotIn(sha, [item["name"] for item in self.plan()["codeCandidates"]])
            self.assertNotIn(sha + "-sqlite", [item["name"] for item in self.plan()["snapshotCandidates"]])
        incompatible = self.add(30, compatible=False)
        fresh = self.add(31, age_days=1)
        unknown = "f" * 40
        (self.releases / unknown).mkdir()
        (self.state / (unknown + "-sqlite")).mkdir()
        self.clean()
        for sha in (incompatible, fresh, unknown):
            self.assertTrue((self.releases / sha).exists())
            self.assertTrue((self.state / (sha + "-sqlite")).exists())

    def test_pending_and_restore_fences_block_all_cleanup_before_deletion(self):
        shas = self.fixture()
        for parent, name in ((self.state, "pending.json"), (self.state, "retention-pending.json"),
                             (self.maintenance, ".restore-pending"), (self.maintenance, ".maintenance")):
            path = parent / name
            path.write_text("pending")
            with self.assertRaises(ValueError):
                self.clean()
            self.assertTrue(all((self.releases / sha).exists() for sha in shas))
            path.unlink()

    def test_live_or_unclean_writers_reject_without_stopping_or_deleting(self):
        shas = self.fixture()
        self.stopped = lambda: (_ for _ in ()).throw(ValueError("writer alive"))
        with self.assertRaisesRegex(ValueError, "writer alive"):
            self.clean()
        self.assertTrue(all((self.releases / sha).exists() for sha in shas))
        self.assertFalse((self.maintenance / ".maintenance").exists())
        fake = lambda *args, **kwargs: type("result", (), {"stdout": "MainPID=10\nControlPID=0\nActiveState=active\nSubState=running\nResult=success\n"})()
        with self.assertRaisesRegex(ValueError, "already be cleanly stopped"):
            retention.require_stopped(fake)

    def test_escape_link_and_candidate_symlink_reject_before_any_deletion(self):
        shas = self.fixture()
        outside = self.base / "outside"
        outside.mkdir()
        (outside / "keep").write_text("preserve")
        link = self.releases / shas[0] / "escape"
        link.symlink_to(outside)
        with self.assertRaises(ValueError):
            self.clean()
        link.unlink()
        directory = self.state / (shas[0] + "-sqlite")
        shutil.rmtree(directory)
        directory.symlink_to(outside)
        with self.assertRaises(ValueError):
            self.clean()
        self.assertEqual((outside / "keep").read_text(), "preserve")
        self.assertTrue(all((self.releases / sha).exists() for sha in shas))

    def test_writable_or_foreign_candidate_and_scan_bound_fail_closed(self):
        shas = self.fixture()
        file = self.releases / shas[0] / "code.js"
        file.chmod(0o666)
        with self.assertRaisesRegex(ValueError, "Writable"):
            self.clean()
        file.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "bound"):
            self.plan(scan_limit=1)
        with patch.object(retention, "ROOT_UID", -1):
            with self.assertRaisesRegex(ValueError, "root-owned"):
                self.clean()
        self.assertTrue(all((self.releases / sha).exists() for sha in shas))

    def test_interrupted_removal_preserves_quarantine_and_blocks_second_attempt(self):
        shas = self.fixture()
        with patch.object(retention.shutil, "rmtree", side_effect=OSError("injected failure")):
            with self.assertRaisesRegex(OSError, "injected failure"):
                self.clean()
        journal = json.loads((self.state / "retention-pending.json").read_text())
        moved = self.releases / journal["moves"][0]["quarantine"]
        self.assertTrue(moved.exists())
        self.assertTrue((self.maintenance / ".maintenance").exists())
        self.assertTrue((self.releases / shas[-1]).exists())
        with self.assertRaisesRegex(ValueError, "reconciliation"):
            self.clean()

    def test_same_device_mount_and_changed_candidate_identity_fail_closed(self):
        shas = self.fixture()
        first = self.releases / shas[0]
        with patch.object(retention, "mount_points", return_value={str(first / "code.js")}):
            with self.assertRaisesRegex(ValueError, "Mounted"):
                self.clean()
        calls = []
        def replaced_candidate():
            calls.append(True)
            if len(calls) == 2:
                first.rename(self.releases / "unresolved-original")
                first.mkdir()
                (first / "keep").write_text("changed after plan")
        self.stopped = replaced_candidate
        with self.assertRaisesRegex(ValueError, "candidate changed"):
            self.clean()
        self.assertTrue((first / "keep").exists())
        self.assertTrue((self.state / "retention-pending.json").exists())

    def test_shared_deploy_lock_and_metadata_record_bound_reject_without_deletion(self):
        shas = self.fixture()
        with (self.state / "deploy.lock").open("a") as lock:
            (self.state / "deploy.lock").chmod(0o600)
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                self.clean()
        budget = {"records": 4095, "deadline": retention.time.monotonic() + 20}
        with self.assertRaisesRegex(ValueError, "bound"):
            retention.domain_entries(self.state, budget)
        self.assertEqual(budget["records"], 4097)
        self.assertTrue(all((self.releases / sha).exists() for sha in shas))


if __name__ == "__main__":
    unittest.main()
