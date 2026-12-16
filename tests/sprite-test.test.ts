import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// scripts/sprite-test is only this repo's configuration; the machinery is scripts/sprite-test-core.sh, a copy of the core
// agent-runtime runs too. The configuration names the core features it uses, so a core that lacks one fails here, and at
// every run, instead of drifting quietly.
const script = fileURLToPath(new URL("../scripts/sprite-test", import.meta.url));
const core = fileURLToPath(new URL("../scripts/sprite-test-core.sh", import.meta.url));

test("scripts/sprite-test and its core are valid bash", () => {
  execFileSync("bash", ["-n", script]);
  execFileSync("bash", ["-n", core]);
  execFileSync("bash", ["-n", join(dirname(script), "sprite-checks")]);
});

test("scripts/sprite-test-core.sh has every feature scripts/sprite-test requires", () => {
  const result = spawnSync("bash", [script, "--check-core"], { encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /all present/);
});

// Run the real coordinator and worker scripts in temporary homes, with a fake transport and detached workload.
// A tiny fixture repo also lets this run in a checkout synced by git archive, which has no .git of its own.
function pool(t: TestContext, runner = script) {
  const root = mkdtempSync(join(tmpdir(), "sprite-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const fly = join(root, "custom path", "fly");
  const worker = join(root, "bots-pool-1");
  const coordinator = join(root, "rt-coordinator", "sprite-test");
  const env: NodeJS.ProcessEnv = {
    PATH: bin, HOME: root, ROOT: root, FLY_BIN: fly, GIT_CONFIG_NOSYSTEM: "1",
    SPRITE_POOL: "1", SPRITE_WAIT_MINUTES: "0", SPRITE_LOST_MINUTES: "0",
  };
  const program = (path: string, body: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "#!/bin/bash\nset -eu\n" + body + "\n", { mode: 0o755 });
  };
  writeFileSync(join(root, "names"), "rt-coordinator\nbots-pool-1\n");
  writeFileSync(join(root, "calls"), "");
  program(fly, `
    call=$(mktemp -d "$ROOT/call.XXXXXXXX")
    printf '%s\\0' "$@" > "$call/argv"
    echo "$call" >> "$ROOT/calls"
    [[ $1 == sprites && $3 == -o && $4 == "$SPRITE_ORG" ]] || exit 2
    case "$2" in
      list) [[ $# == 4 ]]; cat "$ROOT/names"; exit ;;
      create)
        [[ $# == 6 && $5 == --skip-console ]]
        if [[ -e $ROOT/limited ]]; then echo "429 rate_limited" >&2; exit 1; fi
        echo "$6" >> "$ROOT/names"
        if [[ -e $ROOT/timed-out ]]; then echo operation_timeout >&2; exit 1; fi
        echo "Created $6"; exit ;;
      proxy) [[ $# == 7 && $5 == -s && $7 == --ssh ]]; exit ;;
      exec) [[ $5 == -s && $8 == -- && $6 =~ ^[a-z0-9-]+$ ]] ;;
      *) exit 2 ;;
    esac
    export HOME=$ROOT/$6
    mkdir -p "$HOME"; cd "$HOME"
    if [[ $7 == --stdin ]]; then
      cat > "$call/stdin"
      exec < "$call/stdin"
    else
      [[ $7 == --no-stdin ]]
      exec < /dev/null
    fi
    shift 8
    (( $# <= 128 )) || { echo argv_too_long >&2; exit 2; }
    LC_ALL=C
    for arg in "$@"; do
      (( \${#arg} <= 8192 )) || { echo invalid_argv >&2; exit 2; }
    done
    if [[ $1 == bash && \${4:-} == coord && -e $ROOT/unreachable ]]; then exit 1; fi
    if [[ $1 == bash && \${4:-} == remote ]]; then
      # Inspect a separate copy, leaving stdin at byte zero for the real reader.
      mapfile -d '' -t fields < "$call/stdin"
      if [[ \${fields[2]} == claim && -e $ROOT/retry ]]; then
        rm "$ROOT/retry"; echo "429 org_limit_exceeded" >&2; exit 1
      fi
      if [[ \${fields[2]} == poll ]]; then
        if [[ -e $ROOT/lost ]]; then exit 1; fi
        if [[ -e $ROOT/restart ]]; then rm "$ROOT/restart" "$HOME/runs/\${fields[3]}.exit"; fi
      fi
    fi
    exec "$@"
  `);
  // No installed Fly client, SSH, sudo or Docker on this PATH, including during binary discovery.
  const tools = "awk base64 basename bash cat cut date dirname env find flock git grep gzip head hostname mkdir " +
    "mktemp mv od perl pkill rm sed seq sh sha1sum sort stat tail tar touch tr wc whoami";
  for (const name of tools.split(" ")) symlinkSync(join("/usr/bin", name), join(bin, name));
  program(join(bin, "sync"), ":");
  // Skip retry backoff. A background heartbeat's sleep must not keep spawnSync's output pipes open on exit.
  program(join(bin, "sleep"), `
    case "$1" in
      10|20) exit ;;
      60) exec /bin/sleep 2 >/dev/null 2>&1 3>&- ;;
      *) exec /bin/sleep "$@" ;;
    esac
  `);
  program(join(bin, "sprite-env"), `
    echo "$*" >> "$ROOT/services"
    if [[ $* == "services list" ]]; then echo "http docker sprite-test-123-4"; fi
  `);
  program(join(bin, "nohup"), `
    [[ $1 == setsid && $2 == bash ]]
    job=$(basename "$3" .sh)
    echo 'fixture output' > "$HOME/runs/$job.log"
    echo "$JOB_EXIT" > "$HOME/runs/$job.exit"
  `);
  program(join(bin, "rsync"), String.raw`
    while [[ $1 != -e ]]; do shift; done
    host=$(printf '%s\n' "$3" "$4" | sed -n 's/^sprite@\([^:]*\):.*/\1/p')
    proxy=$(printf '%s' "$2" | sed -n "s/^ssh .* -o 'ProxyCommand=\(.*\)'$/\1/p" | sed "s/%h/$host/g")
    [[ -n $proxy && -n $host ]]
    sh -c "$proxy"
    if [[ -e $ROOT/no-rsync ]]; then echo 'connection closed' >&2; exit 12; fi
    echo "Total transferred file size: 0 B"
  `);

  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env });
  git("init", "-q");
  mkdirSync(join(root, "workerd"));
  writeFileSync(join(root, "workerd/package-lock.json"), "{}");
  git("add", "workerd");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "fixture");
  function run(code: number, ...args: string[]) {
    const result = spawnSync("bash", [runner, ...args], { cwd: root, env, encoding: "utf8", timeout: 10_000 });
    const output = result.stdout + result.stderr;
    if (result.error) throw new Error(result.error.message + "\n" + output.slice(-800));
    assert.equal(result.status, code, output);
    return output;
  }
  const calls = () => readFileSync(join(root, "calls"), "utf8").split("\n").filter(Boolean).map((dir) => ({
    args: readFileSync(join(dir, "argv"), "utf8").split("\0").slice(0, -1),
    stdin: () => readFileSync(join(dir, "stdin")),
  }));
  const scripts = () => calls().filter(({ args }) => args[1] === "exec" && args[8] === "bash").map((call) => {
    const [body, ...params] = call.stdin().toString().split("\0");
    assert.equal(params.pop(), "");
    const label = call.args[11];
    assert.deepEqual(call.args.slice(6, 10), ["--stdin", "--", "bash", "-c"]);
    assert.deepEqual(call.args.slice(11), [label, String(params.length)]);
    assert.ok(label === "coord" || label === "remote");
    return { ...call, body, label, params, op: params[label === "coord" ? 0 : 1] };
  });
  const flag = (name: string) => writeFileSync(join(root, name), "");
  return { root, bin, fly, worker, coordinator, env, run, calls, scripts, flag };
}

test("invalid options fail before calling flyctl", (t) => {
  const { run, calls } = pool(t);
  for (const args of [["--grow", "0"], ["--reap", "-1"], ["--shards=2"], ["--targeted"], ["--warm", "--dirty"], ["--unknown"]]) {
    run(2, ...args);
  }
  assert.deepEqual(calls(), []);
});

test("fake fly enforces both Sprites 2 exec limits in bytes and arguments", (t) => {
  const { env, fly } = pool(t);
  const exec = (...args: string[]) => spawnSync(fly, [
    "sprites", "exec", "-o", "camelai", "-s", "bots-pool-1", "--no-stdin", "--",
    "bash", "-c", 'printf "%s" "$1"', "probe", ...args,
  ], { env: { ...env, SPRITE_ORG: "camelai" }, encoding: "utf8" });
  const full = ["é".repeat(4096), ...Array<string>(123).fill("")];
  const ok = exec(...full);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, full[0]);
  const large = exec(full[0] + "x");
  assert.equal(large.status, 2);
  assert.equal(large.stderr, "invalid_argv\n");
  const many = exec(...full, "");
  assert.equal(many.status, 2);
  assert.equal(many.stderr, "argv_too_long\n");
});

test("oversized coordinator and worker scripts arrive on stdin within both exec argv limits", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-test-large-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runner = join(dir, "sprite-test");
  copyFileSync(script, runner);
  const padding = "# " + "x".repeat(48 * 1024);
  writeFileSync(join(dir, "sprite-test-core.sh"), readFileSync(core, "utf8")
    .replace(/^(read -r -d '' (?:COORD|REMOTE) <<'EOF'.*)$/gm, "$1\n" + padding));
  const { run, calls, scripts } = pool(t, runner);
  assert.match(run(0, "--status"), /\(no leases\)[\s\S]*bots-pool-1\s+-/);
  const requests = scripts();
  assert.deepEqual(requests.map(({ label, op }) => [label, op]), [["coord", "list"], ["remote", "status"]]);
  for (const { body } of requests) assert.ok(body.startsWith(padding + "\n"));
  for (const { args } of calls().filter(({ args }) => args[1] === "exec")) {
    const argv = args.slice(args.indexOf("--") + 1);
    assert.ok(argv.length <= 128);
    assert.ok(argv.every((arg) => Buffer.byteLength(arg) <= 8192));
  }
});

test("PATH and ~/.fly/bin/fly discovery, plain list, status and report-only reap", (t) => {
  const { env, root, bin, fly, run, calls, scripts } = pool(t);
  delete env.FLY_BIN;
  env.SPRITE_ORG = "fixture-org";
  symlinkSync(fly, join(bin, "fly"));
  assert.match(run(0, "--stats"), /1 bots-pool-\* sprites[\s\S]*leases: 0/);
  assert.deepEqual(calls()[0].args, ["sprites", "list", "-o", "fixture-org"]);
  mkdirSync(join(root, ".fly/bin"), { recursive: true });
  renameSync(join(bin, "fly"), join(root, ".fly/bin/fly"));
  assert.match(run(0, "--status"), /\(no leases\)[\s\S]*bots-pool-1\s+-/);
  assert.match(run(0, "--reap", "30"), /fly sprites destroy -o fixture-org --yes <name>/);
  assert.deepEqual(calls().map(({ args }) => args[1]), ["list", "exec", "exec", "exec", "exec"]);
  const status = scripts()[2];
  assert.deepEqual(status.args.slice(0, 10), ["sprites", "exec", "-o", "fixture-org", "-s", "bots-pool-1", "--stdin", "--", "bash", "-c"]);
  assert.deepEqual([status.label, ...status.params], ["remote", "bots", "status"]);
  env.FLY_BIN = join(root, "missing");
  assert.match(run(2, "--status"), /install flyctl/);
  assert.match(run(0, "--help"), /FLY_BIN/);
});

test("grow checks the name even after a timeout, then warms it through the selected fly proxy", (t) => {
  const { flag, calls, run, env, root } = pool(t);
  flag("limited");
  assert.match(run(1, "--grow", "1"), /bots-pool-2 did not appear/);
  assert.deepEqual(calls()[1].args, ["sprites", "create", "-o", "camelai", "--skip-console", "bots-pool-2"]);
  rmSync(join(root, "limited"));
  flag("timed-out");
  env.JOB_EXIT = "0";
  assert.match(run(0, "--grow", "1"), /1 of 1 sprites ready/);
  const proxy = ["sprites", "proxy", "-o", "camelai", "-s", "bots-pool-2", "--ssh"];
  assert.deepEqual(calls().find(({ args }) => args[1] === "proxy")?.args, proxy);
  run(2, "--fetch", "bots-pool-20", "runs/test.log");
  assert.match(run(0, "--fetch", "bots-pool-2", "runs/test.log"), /== fetched/);
  assert.deepEqual(calls().at(-1)?.args, proxy);
});

test("claim retries, rsync falls back to tar, and a targeted job preserves argv and exit status", (t) => {
  const { flag, calls, scripts, run, env, worker, coordinator } = pool(t);
  flag("retry");
  flag("no-rsync");
  env.JOB_EXIT = "23";
  assert.match(run(23, "--targeted", "tests/a b.test.ts"), /tar, started[\s\S]*fixture output[\s\S]*exit 23/);
  const requests = scripts();
  assert.equal(requests.filter(({ op }) => op === "claim").length, 2);
  assert.equal(calls().filter(({ args }) => args[1] === "proxy").length, 3);
  for (const { args } of calls()) assert.ok(args.every((arg) => Buffer.byteLength(arg) <= 8192));
  const [tar] = calls().filter(({ args }) => args[8] === "sh");
  const [start] = requests.filter(({ op }) => op === "start");
  const prefix = ["sprites", "exec", "-o", "camelai", "-s", "bots-pool-1", "--stdin", "--"];
  assert.deepEqual(tar.args, [...prefix, "sh", "-c", "cd ~/bots && tar xzf -"]);
  assert.equal(tar.stdin().readUInt16BE(0), 0x1f8b);
  assert.equal(readFileSync(join(worker, "bots/workerd/package-lock.json"), "utf8"), "{}");
  assert.deepEqual(start.args.slice(0, 10), [...prefix, "bash", "-c"]);
  assert.deepEqual(start.args.slice(11), ["remote", "6"]);
  const [dir, op, id, fp, encoded, lease] = start.params;
  assert.deepEqual([dir, op], ["bots", "start"]);
  assert.ok(encoded.length > 8192);
  const job = readFileSync(join(worker, "runs", id + ".sh"), "utf8");
  assert.equal(job, Buffer.from(encoded, "base64").toString());
  execFileSync("bash", ["-n"], { input: job, env });
  assert.match(job, /set -- node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests\/a\\ b.test.ts/);
  assert.match(job, /sprite-env keep-awake --for 5m/);
  assert.match(job, /sprite-env keep-awake --release/);
  assert.match(job, /systemctl restart docker.socket docker.service/);
  assert.equal(readFileSync(join(coordinator, "leases"), "utf8"), "");
  const release = requests.at(-1)!;
  assert.deepEqual(calls().at(-1)?.args, release.args);
  assert.deepEqual([release.label, ...release.params], ["coord", "release", "bots-pool-1", lease, fp]);
  for (const input of [Buffer.from(start.body), start.stdin().subarray(0, -1)]) {
    const partial = spawnSync("bash", start.args.slice(9), { env: { ...env, HOME: worker }, input });
    assert.equal(partial.status, 1);
    assert.match(partial.stderr.toString(), /incomplete sprite-test input/);
  }
});

test("only the owner can renew, start or release a lease", (t) => {
  const { env, fly, scripts, run, worker, coordinator } = pool(t);
  run(0, "--status");
  const [c, r] = scripts();
  const op = (call: typeof c, ...params: string[]) => {
    if (call.label === "remote") params.unshift("bots");
    return spawnSync(fly, [...call.args.slice(0, -1), String(params.length)], {
      input: [call.body, ...params, ""].join("\0"), encoding: "utf8", env: { ...env, SPRITE_ORG: "camelai" },
    });
  };
  const name = "bots-pool-1";
  const first = op(c, "acquire", "1", "300", "7800", "fp", "alice", "ref", name);
  assert.equal(first.status, 0, first.stderr);
  const id = first.stdout.split(" ")[2];
  assert.match(id, /^[0-9a-f]{12}$/);
  assert.equal(op(c, "acquire", "1", "300", "7800", "fp", "bob", "ref", name).status, 75);
  assert.equal(op(c, "heartbeat", name, "wrong", name, id).stdout, "lost bots-pool-1\nok bots-pool-1\n");
  assert.equal(op(c, "release", name, "wrong", "-").status, 0);
  assert.ok(readFileSync(join(coordinator, "leases"), "utf8").includes(id));
  assert.match(op(r, "claim", id, "alice", "300").stdout, /^claimed/);
  assert.equal(op(r, "touch", "wrong").status, 1);
  const late = op(r, "start", "late", "fp", "", "wrong");
  assert.equal(late.status, 1);
  assert.match(late.stdout, /lock is alice, not this run's/);
  assert.equal(op(r, "unlock", "wrong").status, 0);
  assert.equal(readFileSync(join(worker, "lease/owner"), "utf8"), id + " alice\n");
  assert.equal(op(r, "touch", id).status, 0);
  assert.equal(op(r, "unlock", id).status, 0);
  assert.equal(existsSync(join(worker, "lease")), false);
  assert.equal(op(c, "release", name, id, "-").status, 0);
  assert.equal(readFileSync(join(coordinator, "leases"), "utf8"), "");
});

test("a fresh foreign lock blocks a run, a stale lock releases only old job services and the hold", (t) => {
  const { worker, root, coordinator, run, flag, env } = pool(t);
  mkdirSync(join(worker, "lease"), { recursive: true });
  const owner = join(worker, "lease/owner");
  writeFileSync(owner, "other alice\n");
  assert.match(run(75, "HEAD", "true"), /still in use \(alice/);
  assert.equal(readFileSync(owner, "utf8"), "other alice\n");
  assert.match(readFileSync(join(coordinator, "leases"), "utf8"), /^bots-pool-1 held alice/);
  assert.equal(existsSync(join(root, "services")), false);
  utimesSync(join(worker, "lease"), 1, 1);
  flag("unreachable");
  flag("lost");
  env.JOB_EXIT = "0";
  const output = run(69, "HEAD", "true");
  assert.match(output, /probing the sprites one by one/);
  assert.match(output, /took over a stale lease of alice/);
  assert.match(output, /lost contact/);
  assert.equal(readFileSync(join(root, "services"), "utf8"), "services list\nservices delete sprite-test-123-4\nkeep-awake --release\n");
});

test("a restart reclaims the same lease for one retry, or exits 137 when retries are exhausted", (t) => {
  const { run, flag, scripts, worker, env } = pool(t);
  env.JOB_EXIT = "17";
  flag("restart");
  assert.match(run(17, "HEAD", "false"), /running it again.*retry 1 of 1/);
  const claims = scripts().filter(({ op }) => op === "claim");
  assert.equal(claims.length, 2);
  assert.match(claims[0].params[2], /^[0-9a-f]{12}$/);
  assert.equal(claims[0].params[2], claims[1].params[2]);
  rmSync(join(worker, "lease"), { recursive: true });
  env.SPRITE_RETRIES = "0";
  flag("restart");
  assert.match(run(137, "HEAD", "false"), /job died without an exit status/);
});
