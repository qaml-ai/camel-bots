"""Local code/snapshot retention. No cloud, credentials, tenant data or restore.

Install independently beside the reviewed updater. Status is read-only. Cleanup
requires root activation approval, the deploy lock, clean stopped writers and no
pending recovery. Interrupted cleanup remains fenced for operator reconciliation.
"""
import argparse
import fcntl
import json
import math
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time
import uuid

ROOT = Path("/opt/camel-bots")
RELEASES = Path("/opt/camel-bots-releases")
STATE = Path("/var/lib/camel-bots-cicd")
MAINTENANCE = Path("/var/lib/camel-bots-maintenance")
CONFIG = Path("/etc/camel-bots-cicd.json")
UNITS = ("camel-bots-web.service", "camel-bots-runner.service", "camel-bots-source.service")
SHA = re.compile(r"^[a-f0-9]{40}$")
DIGEST = re.compile(r"^[a-f0-9]{64}$")
GIB = 1024**3
HARD_FREE_BYTES = 4 * GIB
WARNING_FREE_BYTES = 8 * GIB
MIN_AGE_SECONDS = 7 * 86400
ROOT_UID = 0


def capacity(releases=RELEASES, state=STATE, disk_usage=shutil.disk_usage):
    # Two bounded statvfs calls; no scan of tenant data or private file contents.
    domains = []
    for name, path in (("code", releases), ("deploymentSnapshots", state)):
        usage = disk_usage(path)
        domains.append({"domain": name, "freeBytes": usage.free, "totalBytes": usage.total})
    minimum = min(item["freeBytes"] for item in domains)
    return {"domains": domains, "minimumFreeBytes": minimum,
            "warning": minimum < WARNING_FREE_BYTES,
            "admissionAllowed": minimum >= HARD_FREE_BYTES,
            "warningThresholdBytes": WARNING_FREE_BYTES, "hardThresholdBytes": HARD_FREE_BYTES}


def assert_capacity(releases=RELEASES, state=STATE):
    result = capacity(releases, state)
    if not result["admissionAllowed"]:
        raise ValueError("At least 4 GiB free required in code and deployment snapshot filesystems")
    return result


def private_root_path(path, directory=True, private=False):
    metadata = path.lstat()
    if path.resolve() != path or stat.S_ISLNK(metadata.st_mode) or metadata.st_uid != ROOT_UID:
        raise ValueError("Canonical root-owned nonsymlink path required")
    if (directory and not stat.S_ISDIR(metadata.st_mode)) or (not directory and not stat.S_ISREG(metadata.st_mode)):
        raise ValueError("Unexpected retention path type")
    if metadata.st_mode & (0o077 if private else 0o022):
        raise ValueError("Unsafe retention path permissions")
    return (metadata.st_dev, metadata.st_ino)


def read_record(path):
    private_root_path(path, directory=False)
    if path.stat().st_size > 65536:
        raise ValueError("Oversized retention metadata")
    with path.open() as handle:
        value = json.load(handle)
    if not isinstance(value, dict):
        raise ValueError("Invalid retention metadata")
    return value


def fingerprint(manifest):
    values = manifest.get("compatibility", {})
    if not isinstance(values, dict) or any(not isinstance(values.get(key), str) or not DIGEST.fullmatch(values[key]) for key in ("schema", "security")):
        raise ValueError("Invalid compatibility fingerprint")
    return values


def mount_points():
    if sys.platform != "linux":
        return set()
    with open("/proc/self/mountinfo", "rb") as handle:
        raw = handle.read(2 * 1024**2 + 1)
    if len(raw) > 2 * 1024**2:
        raise ValueError("Mount metadata exceeds scan bound")
    points = set()
    for line in raw.decode("utf8").splitlines():
        fields = line.split()
        if len(fields) < 6:
            raise ValueError("Invalid mount metadata")
        points.add(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[4]))
    return points


def inventory_tree(path, budget, allow_links):
    """Bounded lstat-only scan. Reject mounts, writable/foreign objects and escapes."""
    identity = private_root_path(path)
    mounted = mount_points()
    if str(path) in mounted:
        raise ValueError("Mounted retention candidate must be reconciled")
    device = identity[0]
    stack = [path]
    total = 0
    while stack:
        directory = stack.pop()
        with os.scandir(directory) as entries:
            for entry in entries:
                budget["count"] += 1
                if budget["count"] > budget["limit"] or time.monotonic() > budget["deadline"]:
                    raise ValueError("Retention metadata scan exceeded its bound")
                metadata = entry.stat(follow_symlinks=False)
                if metadata.st_uid != ROOT_UID or metadata.st_dev != device:
                    raise ValueError("Foreign owner or mounted retention object")
                child = Path(entry.path)
                if str(child) in mounted:
                    raise ValueError("Mounted retention child must be reconciled")
                if stat.S_ISLNK(metadata.st_mode):
                    if not allow_links or os.path.isabs(os.readlink(child)) or not child.resolve().is_relative_to(path):
                        raise ValueError("Retention link escapes its code domain")
                elif metadata.st_mode & 0o022:
                    raise ValueError("Writable retention object")
                elif stat.S_ISDIR(metadata.st_mode):
                    stack.append(child)
                elif stat.S_ISREG(metadata.st_mode):
                    total += metadata.st_size
                else:
                    raise ValueError("Special retention object")
    return {"identity": list(identity), "bytes": total}


def domain_entries(path, budget):
    result = []
    with os.scandir(path) as entries:
        for entry in entries:
            budget["records"] += 1
            if budget["records"] > 4096 or time.monotonic() > budget["deadline"]:
                raise ValueError("Retention metadata scan exceeded its bound")
            result.append(Path(entry.path))
    return sorted(result, key=lambda p: p.name)


def plan(root=ROOT, releases=RELEASES, state=STATE, now=None, scan_limit=250000):
    now = time.time() if now is None else now
    private_root_path(releases)
    private_root_path(state, private=True)
    if not root.is_symlink() or root.resolve().parent != releases:
        raise ValueError("Audited immutable current-code link required")
    current = root.resolve().name
    if not SHA.fullmatch(current):
        raise ValueError("Invalid current code identity")
    private_root_path(root.resolve())
    if root.lstat().st_uid != ROOT_UID:
        raise ValueError("Root-owned current code link required")
    current_manifest = read_record(root.resolve() / "release.json")
    if current_manifest.get("sha") != current:
        raise ValueError("Current manifest identity differs")
    current_fingerprint = fingerprint(current_manifest)
    budget = {"count": 0, "records": 0, "limit": scan_limit, "deadline": time.monotonic() + 20}
    receipts, protected = {}, {current}
    keep_snapshots = {current}
    entries = domain_entries(state, budget)
    code_entries = domain_entries(releases, budget)
    for entry in entries:
        if time.monotonic() > budget["deadline"]:
            raise ValueError("Retention metadata scan exceeded its bound")
        if entry.name == "pending.json" or entry.name.endswith("-receipt.json"):
            record = read_record(entry)
            sha = record.get("sha")
            refs = [record.get("sha"), record.get("previous"), record.get("rollback")]
            refs = [ref for ref in refs if isinstance(ref, str) and SHA.fullmatch(ref)]
            completed = record.get("completedAtUnixSeconds")
            certified = (entry.name == f"{sha}-receipt.json" and isinstance(sha, str) and SHA.fullmatch(sha)
                         and record.get("phase") in {"healthy", "baseline-certified"}
                         and record.get("compatibility") == current_fingerprint
                         and isinstance(record.get("checksum"), str) and DIGEST.fullmatch(record["checksum"])
                         and isinstance(record.get("previous"), str) and SHA.fullmatch(record["previous"])
                         and isinstance(completed, (int, float)) and not isinstance(completed, bool)
                         and math.isfinite(completed) and 0 <= completed <= now)
            if certified:
                receipts[sha] = record
            else:
                # Legacy, rollback, incompatible and unresolved records are retained.
                protected.update(refs)
                keep_snapshots.update(refs)
    newest = sorted(receipts, key=lambda key: (receipts[key]["completedAtUnixSeconds"], key), reverse=True)
    protected.update([sha for sha in newest if sha != current][:2])
    keep_snapshots.update(newest[:3])
    result = {"current": current, "codeCandidates": [], "snapshotCandidates": [],
              "protectedCode": sorted(protected), "protectedSnapshots": sorted(keep_snapshots),
              "retainedUnknown": [], "scannedEntries": 0}
    for directory in code_entries:
        if time.monotonic() > budget["deadline"]:
            raise ValueError("Retention metadata scan exceeded its bound")
        sha = directory.name
        if not SHA.fullmatch(sha) or sha not in receipts or sha in protected:
            result["retainedUnknown"].append({"domain": "code", "name": sha})
            continue
        manifest = read_record(directory / "release.json")
        if manifest.get("sha") != sha or fingerprint(manifest) != current_fingerprint:
            result["retainedUnknown"].append({"domain": "code", "name": sha})
            keep_snapshots.add(sha)
            continue
        if now - receipts[sha]["completedAtUnixSeconds"] < MIN_AGE_SECONDS:
            continue
        item = inventory_tree(directory, budget, allow_links=True)
        result["codeCandidates"].append({"name": sha, **item})
    for directory in entries:
        if time.monotonic() > budget["deadline"]:
            raise ValueError("Retention metadata scan exceeded its bound")
        if not directory.name.endswith("-sqlite"):
            continue
        sha = directory.name.removesuffix("-sqlite")
        if not SHA.fullmatch(sha) or sha not in receipts or sha in keep_snapshots:
            result["retainedUnknown"].append({"domain": "snapshot", "name": directory.name})
            continue
        if now - receipts[sha]["completedAtUnixSeconds"] < MIN_AGE_SECONDS:
            continue
        item = inventory_tree(directory, budget, allow_links=False)
        result["snapshotCandidates"].append({"name": directory.name, **item})
    result["scannedEntries"] = budget["count"]
    result["protectedSnapshots"] = sorted(keep_snapshots)
    result["pendingRecovery"] = any((state / name).exists() or (state / name).is_symlink() for name in ("pending.json", "retention-pending.json"))
    return result


def require_stopped(run=subprocess.run):
    for unit in UNITS:
        result = run(["systemctl", "show", unit, "--property=MainPID,ControlPID,ActiveState,SubState,Result"],
                     check=True, timeout=3, capture_output=True, text=True)
        fields = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
        if any(fields.get(key) != expected for key, expected in {"MainPID": "0", "ControlPID": "0", "ActiveState": "inactive", "SubState": "dead", "Result": "success"}.items()):
            raise ValueError("All writers must already be cleanly stopped; retention never stops them")


def write_json(path, value):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as handle:
        json.dump(value, handle)
        handle.flush()
        os.fsync(handle.fileno())
    sync(path.parent)


def sync(directory):
    fd = os.open(directory, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def cleanup(root=ROOT, releases=RELEASES, state=STATE, maintenance=MAINTENANCE,
            stopped=require_stopped, now=None):
    # No configurable CLI domains. Test-only arguments use isolated fixture roots.
    if os.geteuid() != 0 or not shutil.rmtree.avoids_symlink_attacks:
        raise ValueError("Root and fd-safe recursive removal required")
    private_root_path(releases)
    private_root_path(state, private=True)
    private_root_path(maintenance)
    lock_fd = os.open(state / "deploy.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(lock_fd, "a") as lock:
        deadline = time.monotonic() + 120
        private_root_path(state / "deploy.lock", directory=False, private=True)
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if any((state / name).exists() or (state / name).is_symlink() for name in ("pending.json", "retention-pending.json")):
            raise ValueError("Pending deployment/retention requires reconciliation")
        if any((maintenance / name).exists() or (maintenance / name).is_symlink() for name in (".maintenance", ".restore-pending")):
            raise ValueError("Existing maintenance/restore fence requires reconciliation")
        stopped()
        selection = plan(root, releases, state, now=now)
        nonce = uuid.uuid4().hex
        moves = [{"domain": domain, **item, "quarantine": f".retention-{nonce}-{item['name']}"}
                 for domain, items in (("code", selection["codeCandidates"]), ("snapshot", selection["snapshotCandidates"])) for item in items]
        if not moves:
            return {"deletedCode": [], "deletedSnapshots": [], "capacity": capacity(releases, state)}
        marker = maintenance / ".maintenance"
        marker.mkdir(mode=0o755)
        marker_identity = private_root_path(marker)
        sync(maintenance)
        journal = {"phase": "prepared", "current": selection["current"], "moves": moves, "nonce": nonce}
        write_json(state / "retention-pending.json", journal)
        for item in moves:
            if time.monotonic() > deadline:
                raise ValueError("Retention cleanup deadline exceeded; remains fenced")
            stopped()
            if root.resolve().name != selection["current"] or root.resolve().parent != releases:
                raise ValueError("Current code changed; cleanup remains fenced")
            domain = releases if item["domain"] == "code" else state
            source, quarantine = domain / item["name"], domain / item["quarantine"]
            if list(private_root_path(source)) != item["identity"] or quarantine.exists() or quarantine.is_symlink():
                raise ValueError("Retention candidate changed; cleanup remains fenced")
            inventory_tree(source, {"count": 0, "limit": 250000, "deadline": min(deadline, time.monotonic() + 20)}, allow_links=item["domain"] == "code")
            os.rename(source, quarantine)
            sync(domain)
            # FD-based rmtree unlinks internal code links, never their targets.
            shutil.rmtree(quarantine)
            sync(domain)
        journal["phase"] = "complete"
        write_json(state / f"retention-{nonce}-receipt.json", journal)
        (state / "retention-pending.json").unlink()
        sync(state)
        if private_root_path(marker) != marker_identity:
            raise ValueError("Maintenance fence identity changed; reconciliation required")
        marker.rmdir()
        sync(maintenance)
        return {"deletedCode": [item["name"] for item in moves if item["domain"] == "code"],
                "deletedSnapshots": [item["name"] for item in moves if item["domain"] == "snapshot"],
                "capacity": capacity(releases, state)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--operation", choices=("status", "capacity-guard", "cleanup"), required=True)
    args = parser.parse_args()
    if args.operation == "capacity-guard":
        result = assert_capacity()
    elif args.operation == "status":
        result = {"capacity": capacity(), "retention": plan()}
    else:
        approval = read_record(CONFIG)
        private_root_path(CONFIG, directory=False, private=True)
        if approval.get("approved") is not True or approval.get("retentionApproved") is not True or approval.get("instanceId") != "i-01bf07f861f4983e9" or approval.get("region") != "us-west-2":
            raise ValueError("One-time host/retention activation approval required")
        result = cleanup()
    print(json.dumps(result, sort_keys=True))
