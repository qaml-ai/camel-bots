"""Fly control plane for sprite-test. Only a confirmed fork earns a local receipt."""

import fcntl
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
import uuid


def note(message):
    print(f"== {message}", file=sys.stderr)


def save(path, value, replace=False):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
        try:
            json.dump(value, tmp)
            tmp.flush()
            # Never overwrite another job's receipt, even on a name collision.
            (os.replace if replace else os.link)(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def wait(delay):
    # A cancelled fork may still be waiting for its ID. Don't block shutdown
    # for a long Retry-After while signals are deferred for the receipt.
    if signal.sigpending() & {signal.SIGINT, signal.SIGTERM, signal.SIGHUP}:
        sys.exit(130)
    if time.monotonic() + delay > deadline:
        note("Fly rate limit exceeds SPRITE_WAIT_MINUTES, try later or raise it")
        sys.exit(75)
    note(f"Fly rate limit, waiting {delay:.1f}s")
    time.sleep(delay)


# Share the two sliding windows and Fly's retry advice across local clients.
# Reserve before the request, never holding a lock while waiting on Fly.
def reserve(slots, cooldown=0):
    path = state / "rate.json"
    while True:
        with (state / "rate.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            rates = json.loads(path.read_text()) if path.exists() else {}
            now = time.time()
            ready = rates.get("until", 0)
            if cooldown:
                rates["until"] = max(ready, now + cooldown)
                save(path, rates, replace=True)
                return
            for key in slots:
                limit = 10 if key == "creates" else 30
                times = rates[key] = [t for t in rates.get(key, []) if t > now - 60]
                if len(times) >= limit:
                    ready = max(ready, times[-limit] + 60)
            if ready <= now:
                for key in slots:
                    rates[key].append(now)
                save(path, rates, replace=True)
                return
        wait(ready - now)


def fly(command, *args, confirm=None, before=None, retries=0, script=None):
    slots = {"fork": ("creates", "checkpoints"), "create": ("creates",),
             "checkpoint create": ("checkpoints",)}.get(command)
    argv = [os.environ["FLY_BIN"], "sprites", *command.split(), "-o", org, *args]
    stdin = {"stdin": subprocess.DEVNULL} if script is None else {"input": script}
    backoff = 1
    while True:
        if slots:
            reserve(slots)
        if before:
            before()  # Revalidate the ID before *every* destroy, including retries.
        # A Ctrl-C sent to the process group must leave the shell's cleanup
        # trap a confirmed receipt. Keep queueing and retries interruptible.
        if confirm:
            mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGINT, signal.SIGTERM, signal.SIGHUP})
        try:
            result = subprocess.run(argv, **stdin, capture_output=True, text=True,
                                    start_new_session=command in ("fork", "info"))
            if result.returncode == 0:
                try:
                    value = json.loads(result.stdout) if "--json" in args else result.stdout
                except json.JSONDecodeError as exc:
                    raise RuntimeError(f"invalid JSON from fly sprites {command}") from exc
                if confirm:
                    confirm(value)
                return value
        finally:
            if confirm:
                signal.pthread_sigmask(signal.SIG_SETMASK, mask)
        error = (result.stderr or result.stdout).strip()
        hint = re.search(r"(?:retry-after\s*[:=]?\s*|try again in\s+)(\d+(?:\.\d+)?)", error, re.I)
        if not hint and not re.search(r"\b429\b|too many requests|rate[ _-]limit|org_limit_exceeded"
                                       r"|maximum concurrent sprites limit|concurrent sprites are in use"
                                       r"|the limit is \d+ sprites per", error, re.I):
            if retries:
                retries -= 1
                time.sleep(1)
                continue
            raise RuntimeError(f"fly sprites {command} failed: {error}")
        delay = (hint and float(hint[1])) or backoff
        backoff = min(60, 2 * backoff)
        if slots:
            reserve(slots, cooldown=delay)
        else:
            wait(delay)


def check_golden(create=False):
    listing = fly("list", "--prefix", golden, "--json")
    # An environment credential can choose the organization even with -o.
    if (listing.get("org") or {}).get("name", org) != org:
        raise RuntimeError("Fly selected a different organization")
    sprites = listing["sprites"]
    if not isinstance(sprites, list):
        raise ValueError("invalid response from fly sprites list")
    for sprite in sprites:
        if sprite["name"] == golden:
            if sprite.get("organization", org) != org:
                raise RuntimeError(f"refusing {golden} in a different organization")
            labels = sprite.get("labels")
            if not isinstance(labels, list) or marker not in labels:
                raise RuntimeError(f"refusing {golden} without the {marker} label")
            return
    if not create:
        raise RuntimeError(f"{golden} is missing, run scripts/sprite-test --warm")
    fly("create", "--skip-console", "--label", marker, golden)


def versions(include_auto=False):
    flags = ["--include-auto"] if include_auto else []
    rows = fly("checkpoint list", "-s", golden, *flags, "--json")
    return {row["id"] for row in rows if re.fullmatch(r"v[1-9][0-9]*", row["id"])
            and (include_auto or not row.get("is_auto"))}


def checkpoint_marker(name, action, owner=None, record=None):
    # The checkpoint captures the staged file. Only a verified create can
    # replace the published file that clients read on the live golden.
    args = (owner, record) if record is not None else ()
    contents = fly("exec", "-s", name, "--stdin", "--", "sh", "-se", "--", action, *args, script=r'''
        cd "$HOME"
        case "$1" in
          read) if [ -f .sprite-test-published ]; then cat .sprite-test-published; fi ;;
          verify) cat .sprite-test-snapshot ;;
          seal|publish)
            [ "$(readlink .sprite-test-refresh)" = "$2" ] || { echo "lost refresh ownership" >&2; exit 1; }
            if [ "$1" = seal ]; then
              file=.sprite-test-snapshot
              tmp=$(mktemp .sprite-test-snapshot.XXXXXXXX)
              printf '%s\n' "$3" > "$tmp"
              mv -fT "$tmp" "$file"
            else
              file=.sprite-test-published
              [ "$(cat .sprite-test-snapshot)" = "$3" ] || { echo "checkpoint marker changed" >&2; exit 1; }
              mv -fT .sprite-test-snapshot "$file"
            fi
            sync
            cat "$file" ;;
          *) exit 2 ;;
        esac
    ''')
    # An empty stdin stream can make sh exit successfully without doing any work.
    if record is not None and contents != record + "\n":
        raise RuntimeError(f"could not confirm checkpoint marker {action} on {name}")
    return contents[:-1] if contents.endswith("\n") else contents


def publish(sha, owner):
    check_golden()
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("expected a full commit SHA")
    # Fly assigns the ID during create. Stage the next candidate, then fail
    # closed on gaps, concurrent creates or a missing/ambiguous confirmation.
    before = versions(include_auto=True)
    version = "v" + str(1 + max((int(v[1:]) for v in before), default=0))
    record = f"{version} {sha} {uuid.uuid4().hex}"
    checkpoint_marker(golden, "seal", owner, record)
    result = fly("checkpoint create", "-s", golden, "--json")
    if (result["sprite"] != golden or result.get("checkpoint", version) != version
            or versions() - before != {version}):
        raise RuntimeError(f"could not verify new checkpoint {version} on {golden}, retry --refresh")
    checkpoint_marker(golden, "publish", owner, record)
    return version


def parse_marker(record):
    if not re.fullmatch(r"v[1-9][0-9]* [0-9a-f]{40} [0-9a-f]{32}", record):
        raise ValueError(f"missing or invalid checkpoint marker on {golden}, run scripts/sprite-test --warm")
    return record.split()


def resolve():
    check_golden()
    record = checkpoint_marker(golden, "read")
    version, _, _ = parse_marker(record)
    if version not in versions():
        raise RuntimeError(f"published checkpoint {version} missing on {golden}, run scripts/sprite-test --refresh")
    return record


def identity(name, sprite=None, *, newly_forked=False):
    if sprite is not None:
        if sprite.get("name", name) != name or sprite.get("organization", org) != org:
            raise RuntimeError(f"unexpected fork identity for {name}")
        sprite.setdefault("name", name)  # Already verified via sprite_name.
    if sprite is None or not sprite.get("id"):
        # The fork event may supply only status and vm_id. Only the sprite
        # ID authorizes cleanup. A new name can take a moment to appear.
        sprite = fly("info", "-s", name, "--json", retries=2 if newly_forked else 0)
    if (not isinstance(sprite, dict) or sprite.get("name") != name or sprite.get("organization", org) != org
            or not isinstance(sprite.get("id"), str) or not sprite["id"].strip()):
        raise RuntimeError(f"cannot verify identity for {name}")
    return sprite["id"]


def receipt(name):
    if not re.fullmatch(rf"{pool}-job-[0-9a-f]{{24}}", name):
        raise ValueError(f"invalid fork name {name}")
    path = jobs / f"{name}.json"
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise ValueError(f"invalid receipt path for {name}")
    return path


def fork(record, name, pid, keep):
    version, _, _ = parse_marker(record)
    path = receipt(name)
    if path.exists() or not 0 < int(pid) <= 2147483647 or keep not in ("0", "1"):
        raise ValueError(f"invalid fork request or existing receipt for {name}")

    def confirm(result):
        if (result["source"], result["checkpoint"], result["sprite_name"]) != (golden, version, name):
            raise RuntimeError(f"cannot verify fork response for {name}")
        try:
            sprite_id = identity(name, result.get("sprite"), newly_forked=True)
            save(path, dict(org=org, golden=golden, name=name, id=sprite_id, host=socket.gethostname(),
                            pid=int(pid), keep=keep == "1", created=time.time()))
        except (Exception, SystemExit):
            note(f"Fly confirmed {name} but could not record its identity. Check it manually.")
            raise

    fly("fork", "-s", golden, "--checkpoint", version, "--name", name, "--json", confirm=confirm)
    # Save the receipt first so a mismatched snapshot still gets cleaned up.
    if checkpoint_marker(name, "verify") != record:
        raise RuntimeError(f"{name} does not contain the published checkpoint marker for {version}")


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


def read_job(file, name):
    job = json.load(file)
    if (job["org"] != org or job["golden"] != golden or job["name"] != name or job["host"] != socket.gethostname()
            or type(job["pid"]) is not int or not 0 < job["pid"] <= 2147483647
            or type(job["keep"]) is not bool or type(job["created"]) not in (int, float)
            or not 0 < job["created"] <= time.time()
            or not isinstance(job["id"], str) or not job["id"].strip()):
        raise ValueError("invalid local fork receipt")
    return job


def finish(name, owner=None, days=0):
    path = receipt(name)
    try:
        file = path.open()
    except FileNotFoundError:
        return
    with file:
        fcntl.flock(file, fcntl.LOCK_EX)
        if not path.exists() or path.is_symlink() or not os.path.samefile(path, file.fileno()):
            return
        job = read_job(file, name)
        if owner is not None and int(owner) != job["pid"]:
            raise RuntimeError(f"owner mismatch for {name}")
        if job["keep"]:
            if owner:
                note(f"kept {name}")
            return
        if owner is None and (alive(job["pid"]) or time.time() - job["created"] < days * 86400):
            return

        def verify():
            if identity(name) != job["id"]:
                raise RuntimeError(f"refusing to destroy {name}, sprite ID changed")

        fly("destroy", "--yes", name, before=verify)
        path.unlink()
        note(f"destroyed {name}")


def report(op, days="0"):
    if not days.isdecimal():
        raise ValueError("--reap expects a nonnegative number of days")
    if op != "reap":
        version, sha, _ = parse_marker(resolve())
        print(golden, version, sha)
    counts = dict(active=0, kept=0, orphan=0)
    failed = False
    for path in sorted(jobs.glob(f"{pool}-job-*.json")):
        try:
            if op == "reap":
                finish(path.stem, days=int(days))
                continue
            with receipt(path.stem).open() as file:
                job = read_job(file, path.stem)
            status = "kept" if job["keep"] else "active" if alive(job["pid"]) else "orphan"
            counts[status] += 1
            if op == "status":
                print(path.stem, status, job["pid"])
        except (ValueError, KeyError, TypeError, OSError, RuntimeError) as exc:
            note(f"skipping {path.stem}: {exc}")
            failed |= isinstance(exc, (RuntimeError, OSError))
    if op == "stats":
        print(" ".join(f"{key}={n}" for key, n in counts.items()))
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    try:
        golden, op, *args = sys.argv[1:]
        org = os.environ["SPRITE_ORG"]
        pool = golden[:-len("-golden")]
        if (not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*-golden", golden)
                or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*", org)):
            raise ValueError("invalid golden name or org")
        marker = f"sprite-test-{pool}"
        state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "sprite-test" / org
        jobs = state / "jobs"
        jobs.mkdir(mode=0o700, parents=True, exist_ok=True)
        minutes = float(os.environ.get("SPRITE_WAIT_MINUTES") or 30)
        if not 0 <= minutes < float("inf"):
            raise ValueError("expected nonnegative SPRITE_WAIT_MINUTES")
        deadline = time.monotonic() + minutes * 60
        if op == "prepare":
            check_golden(create=True)
        elif op == "resolve":
            print(resolve())
        elif op == "publish":
            print(publish(*args))
        elif op == "fork":
            fork(*args)
        elif op == "finish":
            finish(args[0], args[1])
        elif op in ("status", "stats", "reap"):
            report(op, *args)
        else:
            raise ValueError(f"unknown operation {op}")
    except KeyboardInterrupt:
        sys.exit(130)
    except (ValueError, TypeError, AttributeError, KeyError, IndexError, OSError, RuntimeError) as error:
        note(error)
        sys.exit(1)
