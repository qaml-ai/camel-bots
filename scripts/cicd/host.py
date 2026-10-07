"""Reviewed host-side code updater. Install separately; never run from an artifact.

No cloud provisioning, credential loading, database restoration, owner-fence deletion,
service-unit edits, sandbox-image updates or generated-source execution.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import sqlite3
import subprocess
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from camel_bots_retention import assert_capacity

SHA = re.compile(r"^[a-f0-9]{40}$")
DIGEST = re.compile(r"^[a-f0-9]{64}$")
UNITS = ["camel-bots-web.service", "camel-bots-runner.service", "camel-bots-source.service"]
DATA = [Path("/var/lib/camel-bots-web"), Path("/var/lib/camel-bots-runner"), Path("/var/lib/camel-bots-source")]
MAINTENANCE = Path("/var/lib/camel-bots-maintenance")
STATE = Path("/var/lib/camel-bots-cicd")
ROOT = Path("/opt/camel-bots")
RELEASES = Path("/opt/camel-bots-releases")


def run(*args, timeout=60):
    return subprocess.run(args, check=True, timeout=timeout, text=True,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout.strip()


def atomic_json(path, value):
    temp = path.with_suffix(".tmp")
    with open(temp, "x", encoding="utf8") as f:
        os.chmod(temp, 0o600)
        json.dump(value, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, path)
    sync_directory(path.parent)


def sync_directory(path):
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def safe_extract(archive, destination):
    """Bound expansion and reject link/path traversal before extracting anything."""
    with tarfile.open(archive, "r:gz") as tar:
        members, expanded = [], 0
        for member in tar:
            members.append(member)
            expanded += member.size
            if len(members) > 100000 or expanded > 1024**3:
                raise ValueError("Artifact expansion exceeds code budget")
        names, links = set(), set()
        for m in members:
            p = PurePosixPath(m.name)
            if p.is_absolute() or ".." in p.parts or str(p) in names:
                raise ValueError("Unsafe or duplicate archive path")
            names.add(str(p))
            if "__pycache__" in p.parts or p.suffix in {".pyc", ".pyo"}:
                raise ValueError("Bytecode cache is not release source")
            if p.parts and p.parts[0] not in {"server", "runner", "scripts", "deploy", ".github", "dist", "node_modules", ".runner-build", "package.json", "package-lock.json", "release.json"}:
                raise ValueError("Unexpected code root")
            if not (m.isfile() or m.isdir() or m.issym()):
                raise ValueError("Special files and hard links are forbidden")
            if m.issym():
                # Resolve lexical '..' only within this release; no absolute targets.
                if PurePosixPath(m.linkname).is_absolute():
                    raise ValueError("Absolute symlink")
                resolved = os.path.normpath(str(p.parent / m.linkname))
                if resolved == ".." or resolved.startswith("../"):
                    raise ValueError("Escaping symlink")
                links.add(str(p))
        for m in members:
            if any(str(parent) in links for parent in PurePosixPath(m.name).parents):
                raise ValueError("Archive writes through symlink")
        for m in members:
            m.uid = m.gid = 0
            m.uname = m.gname = "root"
            m.mode = (0o755 if m.isdir() or m.mode & 0o111 else 0o644)
        tar.extractall(destination, members=members, filter="data")


def compatible(current, candidate):
    for m in (current, candidate):
        if m.get("version") != 1 or not SHA.fullmatch(m.get("sha", "")) or m.get("platform") != "linux-x64" or m.get("node") != "v22.21.1":
            raise ValueError("Invalid code manifest")
        if any(not DIGEST.fullmatch(m.get("compatibility", {}).get(k, "")) for k in ("schema", "security")):
            raise ValueError("Missing migration/security fingerprints")
    if current["compatibility"] != candidate["compatibility"]:
        raise ValueError("Schema or security change requires a separate reviewed migration")


def switch_link(root, release):
    next_link = root.with_name(root.name + ".next")
    if next_link.exists() or next_link.is_symlink():
        raise ValueError("Unreconciled code switch")
    next_link.symlink_to(release, target_is_directory=True)
    os.replace(next_link, root)
    sync_directory(root.parent)


def backup_sqlite(data_dirs, destination):
    destination.mkdir(mode=0o700)
    total = 0
    deadline = time.monotonic() + 120
    def bounded_backup(status, remaining, pages):
        if time.monotonic() > deadline:
            raise RuntimeError("Private snapshot deadline exceeded")
    for directory in data_dirs:
        for path in directory.rglob("*"):
            if path.is_symlink():
                raise ValueError("Unexpected symlink in private state; operator review needed")
            if not path.is_file() or path.suffix not in {".sqlite", ".db"}:
                continue
            target = destination / directory.name / path.relative_to(directory)
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            total += path.stat().st_size
            if total > 2 * 1024**3:
                raise ValueError("SQLite snapshot exceeds private backup budget")
            with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=5) as source:
                if source.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                    raise ValueError("SQLite integrity gate failed")
                with sqlite3.connect(target) as copied:
                    source.backup(copied, pages=256, progress=bounded_backup)
            os.chmod(target, 0o600)
    if total == 0:
        raise ValueError("Expected existing SQLite state")


def health_once():
    for unit in UNITS:
        if run("systemctl", "is-active", unit, timeout=3) != "active":
            return False
    for socket in (Path("/run/camel-bots/runner.sock"), Path("/run/camel-bots-source/objects.sock")):
        if not socket.is_socket():
            return False
    for path, expected in (("/", 200), ("/api/session", 401), ("/api/bots", 401)):
        request = urllib.request.Request("http://127.0.0.1:4310" + path, headers={"Host": "bots.camelai.com"})
        try:
            with urllib.request.urlopen(request, timeout=3) as response:
                status = response.status
        except urllib.error.HTTPError as e:
            status = e.code
        if status != expected:
            return False
    return True


def wait_healthy(attempts=20):
    for attempt in range(attempts):
        try:
            if health_once():
                return
        except (subprocess.SubprocessError, OSError):
            pass
        if attempt + 1 < attempts:
            time.sleep(2)
    raise RuntimeError("Bounded service/socket/HTTP health check failed")


def stop_writers():
    # Stop ingress first, then runner, then publisher. Never remove runner .owner.
    for unit in UNITS:
        run("systemctl", "stop", unit)
    for unit in UNITS:
        if run("systemctl", "show", unit, "--property=MainPID", "--value") != "0":
            raise RuntimeError("Writer still alive; reconciliation required")
        # A forced systemd timeout can leave uncertain external effects.
        if run("systemctl", "show", unit, "--property=Result", "--value") != "success":
            raise RuntimeError("Unclean service stop; reconciliation required")


def start_services():
    for unit in reversed(UNITS):
        run("systemctl", "start", unit)


def require_no_recovery():
    for path in [MAINTENANCE / name for name in (".maintenance", ".restore-pending")] + [STATE / name for name in ("pending.json", "retention-pending.json")]:
        if path.exists() or path.is_symlink():
            raise ValueError("Existing deployment/retention/restore recovery must be reconciled")


def deploy(sha, checksum, expected):
    if os.geteuid() != 0 or not SHA.fullmatch(sha) or not SHA.fullmatch(expected) or not DIGEST.fullmatch(checksum):
        raise ValueError("Root execution with full reviewed identifiers required")
    config_path = Path("/etc/camel-bots-cicd.json")
    stat = config_path.lstat()
    if not config_path.is_file() or config_path.is_symlink() or stat.st_uid != 0 or stat.st_mode & 0o077:
        raise ValueError("Private root-owned activation approval required")
    config = json.loads(config_path.read_text())
    bucket = config.get("artifactBucket", "")
    if config.get("approved") is not True or config.get("instanceId") != "i-01bf07f861f4983e9" or config.get("region") != "us-west-2" or not re.fullmatch(r"camel-bots-cicd-904534089871-[a-z0-9-]+", bucket):
        raise ValueError("Dedicated host activation approval mismatch")
    if not ROOT.is_symlink() or ROOT.resolve().parent != RELEASES:
        raise ValueError("Separately approved immutable-layout bootstrap required")
    STATE.mkdir(mode=0o700, exist_ok=True)
    with open(STATE / "deploy.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require_no_recovery()
        previous = ROOT.resolve()
        current = json.loads((previous / "release.json").read_text())
        if current["sha"] != expected or sha == expected:
            raise ValueError("Stale or repeated deployment; compare-and-swap failed")
        release = RELEASES / sha
        if release.exists():
            raise ValueError("Existing release requires reconciliation; never overwrite")
        assert_capacity(RELEASES, STATE)
        with tempfile.TemporaryDirectory(prefix="stage-", dir=RELEASES) as staging:
            stage = Path(staging)
            archive = stage / "release.tar.gz"
            key = f"releases/{sha}/{checksum}.tar.gz"
            run("aws", "--region", "us-west-2", "--cli-connect-timeout", "10", "--cli-read-timeout", "30", "s3api", "get-object", "--bucket", bucket, "--key", key, str(archive))
            with archive.open("rb") as f:
                if hashlib.file_digest(f, "sha256").hexdigest() != checksum:
                    raise ValueError("Downloaded code checksum mismatch")
            extracted = stage / "code"
            extracted.mkdir()
            safe_extract(archive, extracted)
            candidate = json.loads((extracted / "release.json").read_text())
            if candidate["sha"] != sha:
                raise ValueError("Code SHA mismatch")
            compatible(current, candidate)
            if run("node", "--version") != "v22.21.1":
                raise ValueError("Host Node differs from tested artifact")
            os.rename(extracted, release)
            sync_directory(RELEASES)
        # Extraction consumes capacity; never start a switch below the hard guard.
        assert_capacity(RELEASES, STATE)
        activate(previous, release, sha, checksum)


def activate(previous, release, sha, checksum):
    receipt = {"sha": sha, "previous": previous.name, "checksum": checksum, "phase": "prepared",
               "compatibility": json.loads((release / "release.json").read_text())["compatibility"]}
    atomic_json(STATE / "pending.json", receipt)
    marker = MAINTENANCE / ".maintenance"
    marker.mkdir(mode=0o755)
    sync_directory(MAINTENANCE)
    # Failure before a clean stop leaves the fence and receipt for an operator.
    stop_writers()
    backup_sqlite(DATA, STATE / (sha + "-sqlite"))
    receipt["phase"] = "stopped-snapshotted"
    atomic_json(STATE / "pending.json", receipt)
    switch_link(ROOT, release)
    receipt["phase"] = "switched"
    atomic_json(STATE / "pending.json", receipt)
    marker.rmdir()
    sync_directory(MAINTENANCE)
    try:
        start_services()
        wait_healthy()
    except Exception:
        marker.mkdir(mode=0o755, exist_ok=True)
        try:
            stop_writers()
            switch_link(ROOT, previous)
            marker.rmdir()
            start_services()
            wait_healthy()
            receipt["phase"] = "rolled-back-healthy"
        except Exception:
            marker.mkdir(mode=0o755, exist_ok=True)
            (MAINTENANCE / ".restore-pending").mkdir(mode=0o755, exist_ok=True)
            receipt["phase"] = "rollback-uncertain"
            atomic_json(STATE / "pending.json", receipt)
            raise RuntimeError("Rollback uncertain: fenced; operator reconciliation required") from None
        receipt["completedAtUnixSeconds"] = time.time()
        atomic_json(STATE / (sha + "-receipt.json"), receipt)
        (STATE / "pending.json").unlink()
        sync_directory(STATE)
        raise RuntimeError("New release failed health; previous code restored and healthy") from None
    receipt["phase"] = "healthy"
    receipt["completedAtUnixSeconds"] = time.time()
    atomic_json(STATE / (sha + "-receipt.json"), receipt)
    (STATE / "pending.json").unlink()
    sync_directory(STATE)
    print(json.dumps(receipt))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--operation", choices=["apply", "status"], required=True)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--checksum", required=True)
    parser.add_argument("--expected-current", required=True)
    args = parser.parse_args()
    if args.operation == "status":
        if not ROOT.is_symlink() or ROOT.resolve().parent != RELEASES or (STATE / "pending.json").exists() or any((MAINTENANCE / p).exists() for p in (".maintenance", ".restore-pending")):
            raise ValueError("Host layout or pending state needs reconciliation")
        sha = json.loads((ROOT / "release.json").read_text())["sha"]
        if not SHA.fullmatch(sha):
            raise ValueError("Invalid installed SHA")
        print(json.dumps({"sha": sha}))
    else:
        deploy(args.sha, args.checksum, args.expected_current)
