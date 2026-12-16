import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The repository configuration names its required features. Fail loudly if it drifts from the core.
const script = fileURLToPath(new URL("../scripts/sprite-test", import.meta.url));
const core = fileURLToPath(new URL("../scripts/sprite-test-core.sh", import.meta.url));

function markerArgs(name: string, action: string, org = "camelai") {
  return ["sprites", "exec", "-o", org, "-s", name, "--stdin", "--", "sh", "-se", "--", action];
}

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

// Run the actual provisioning and job control scripts in temporary homes, with a fake transport and detached workload.
// A tiny fixture repo also lets this run in a checkout synced by git archive, which has no .git of its own.
function fixture(t: TestContext, runner = script) {
  const root = mkdtempSync(join(tmpdir(), "sprite-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const fly = join(root, "custom path", "fly");
  const jobs = join(root, ".local/state/sprite-test/camelai/jobs");
  const golden = join(root, "bots-golden");
  mkdirSync(golden);
  writeFileSync(join(golden, "label"), "sprite-test-bots");
  writeFileSync(join(golden, "version"), "7");
  const published = join(golden, ".sprite-test-published");
  writeFileSync(published, "v7 " + "a".repeat(40) + " " + "b".repeat(32) + "\n");
  copyFileSync(published, join(golden, "snapshot-v7"));
  const env: NodeJS.ProcessEnv = {
    PATH: bin, HOME: root, ROOT: root, FLY_BIN: fly, GIT_CONFIG_NOSYSTEM: "1",
    JOB_EXIT: "0", SPRITE_WAIT_MINUTES: "0", SPRITE_LOST_MINUTES: "0",
  };
  const program = (path: string, body: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "#!/bin/bash\nset -eu\n" + body + "\n", { mode: 0o755 });
  };
  writeFileSync(join(root, "calls"), "");
  program(fly, `
    call=$(mktemp -d "$ROOT/call.XXXXXXXX")
    printf '%s\\0' "$@" > "$call/argv"
    echo "$call" >> "$ROOT/calls"
    [[ $1 == sprites ]]
    golden=$ROOT/bots-golden
    if [[ $2 == checkpoint ]]; then
      [[ $4 == -o && $5 == "$SPRITE_ORG" && $6 == -s && $7 == bots-golden ]]
      version=$(cat "$golden/version")
      if [[ $3 == create ]]; then
        [[ $# == 8 && $8 == --json ]]
        if [[ -e $ROOT/fail-checkpoint ]]; then echo operation_timeout >&2; exit 1; fi
        version=$((version+1))
        if [[ -e $ROOT/gap ]]; then version=$((version+1)); fi
        # Capture exactly the bytes on disk at the instant Fly snapshots the golden.
        cp "$golden/.sprite-test-snapshot" "$golden/snapshot-v$version"
        if [[ -e $ROOT/concurrent ]]; then
          version=$((version+1))
          cp "$golden/.sprite-test-snapshot" "$golden/snapshot-v$version"
        fi
        echo "$version" > "$golden/version"
        if [[ -e $ROOT/no-version ]]; then echo '{"sprite":"bots-golden"}'
        else printf '{"sprite":"bots-golden","checkpoint":"v%s"}\\n' "$version"; fi
      else
        [[ $3 == list && ( ( $# == 8 && $8 == --json ) || ( $# == 9 && $8 == --include-auto && $9 == --json ) ) ]]
        # Live Sprites 2 lists only id and create_time, including oldest-first lists.
        printf '['; sep=
        for ((i=1; i<=version; i++)); do
          [[ -f $golden/snapshot-v$i ]] || continue
          printf '%s{"id":"v%s","create_time":"2026-12-16T17:00:00Z"}' "$sep" "$i"
          sep=,
        done
        if [[ -e $ROOT/decoys ]]; then
          printf '%s{"id":"Current"},{"id":"v100","is_auto":true},{"id":"v99","comment":"sprite-test-bots %040d %032d"}' "$sep" 1 2
        fi
        echo ']'
      fi
      exit
    fi
    [[ $3 == -o && $4 == "$SPRITE_ORG" ]]
    case "$2" in
      list)
        if [[ $# == 4 ]]; then
          for path in "$ROOT"/bots-*; do [[ ! -e $path/destroyed ]] && basename "$path"; done
        else
          [[ $# == 7 && $5 == --prefix && $6 == bots-golden && $7 == --json ]]
          if [[ -e $ROOT/wrong-org ]]; then echo '{"org":{"name":"elsewhere"},"sprites":[]}'; exit; fi
          if [[ -d $golden ]]; then
            printf '{"sprites":[{"name":"bots-golden","labels":["%s"]}]}\\n' "$(cat "$golden/label")"
          else echo '{"sprites":[{"name":"bots-golden-other"}]}'; fi
        fi
        exit 0 ;;
      create)
        [[ $# == 8 && $5 == --skip-console && $6 == --label && $7 == sprite-test-bots && $8 == bots-golden ]]
        mkdir "$golden"
        echo "$7" > "$golden/label"; echo 0 > "$golden/version"
        if [[ -e $ROOT/timed-out ]]; then echo operation_timeout >&2; exit 1; fi
        echo "Created $8"; exit ;;
      fork)
        [[ $# == 11 && $5 == -s && $6 == bots-golden && $7 == --checkpoint && $8 =~ ^v[1-9][0-9]*$ ]]
        [[ -f $golden/snapshot-$8 && \${8#v} -le $(cat "$golden/version") ]]
        name=\${10}
        [[ $9 == --name && $name =~ ^bots-job-[0-9a-f]{24}$ && \${11} == --json ]]
        if [[ -e $ROOT/limited ]]; then rm "$ROOT/limited"; echo "429 rate_limited Retry-After: 2" >&2; exit 1; fi
        if [[ -e $ROOT/backoff ]]; then
          if [[ -e $ROOT/once ]]; then rm "$ROOT/backoff"; else touch "$ROOT/once"; fi
          echo '429 org_limit_exceeded' >&2; exit 1
        fi
        if [[ -e $ROOT/collision ]]; then echo already_exists >&2; exit 1; fi
        mkdir "$ROOT/$name"; mkdir "$ROOT/$name/bots" "$ROOT/$name/runs"
        cp "$golden/snapshot-$8" "$ROOT/$name/.sprite-test-snapshot"
        if [[ -e $ROOT/wrong-nonce ]]; then sed -i 's/ [0-9a-f]*$/ 00000000000000000000000000000000/' "$ROOT/$name/.sprite-test-snapshot"; fi
        echo "id-$name" > "$ROOT/$name/id"
        if [[ -e $ROOT/slow-fork ]]; then touch "$ROOT/forking"; /bin/sleep 0.4; fi
        printf '{"source":"%s","checkpoint":"%s","sprite_name":"%s"' "$6" "$8" "$name"
        if [[ -e $ROOT/vm-only ]]; then printf ',"sprite":{"status":"running","vm_id":"vm-fixture"}'
        elif [[ ! -e $ROOT/no-id ]]; then printf ',"sprite":{"name":"%s","id":"id-%s"}' "$name" "$name"; fi
        echo '}'; exit ;;
      info)
        [[ $# == 7 && $5 == -s && $7 == --json && ! -e $ROOT/$6/destroyed ]]
        if [[ -e $ROOT/not-visible ]]; then rm "$ROOT/not-visible"; echo 'not found' >&2; exit 1; fi
        printf '{"name":"%s","id":"%s","organization":"%s"}\\n' "$6" "$(cat "$ROOT/$6/id")" "$4"; exit ;;
      destroy)
        [[ $# == 6 && $5 == --yes && $6 =~ ^bots-job-[0-9a-f]{24}$ && ! -e $ROOT/$6/destroyed ]]
        if [[ -e $ROOT/fail-destroy ]]; then echo unavailable >&2; exit 1; fi
        touch "$ROOT/$6/destroyed"; exit ;;
      proxy) [[ $# == 7 && $5 == -s && $7 == --ssh && ! -e $ROOT/$6/destroyed ]]; exit ;;
      exec) [[ $5 == -s && $8 == -- && $6 =~ ^[a-z0-9-]+$ && ! -e $ROOT/$6/destroyed ]] ;;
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
    if [[ $1 == sh && $2 == -se && -e $ROOT/drop-$4 ]]; then exec < /dev/null; fi
    if [[ $1 == bash && \${4:-} == remote ]]; then
      # Inspect a separate copy, leaving stdin at byte zero for the real reader.
      mapfile -d '' -t fields < "$call/stdin"
      if [[ \${fields[2]} == start && -e $ROOT/retry ]]; then
        rm "$ROOT/retry"; echo "429 org_limit_exceeded. Try again in 7s." >&2; exit 1
      fi
      if [[ \${fields[2]} == poll ]]; then
        if [[ -e $ROOT/block ]]; then echo "$HOME" >> "$ROOT/polling"; exec /bin/sleep 20; fi
        if [[ -e $ROOT/lost ]]; then exit 1; fi
        if [[ -e $ROOT/restart ]]; then rm "$ROOT/restart" "$HOME/runs/\${fields[3]}.exit"; fi
      fi
    fi
    exec "$@"
  `);
  // No installed Fly client, SSH, sudo or Docker on this PATH, including during binary discovery.
  const tools = "awk base64 basename bash cat cp cut date dirname find git grep gzip head ln mkdir mktemp " +
    "mv od perl python3 readlink rm sed seq sh sha256sum sort stat tail tar touch tr wc";
  for (const name of tools.split(" ")) symlinkSync(join("/usr/bin", name), join(bin, name));
  program(join(bin, "sync"), ":");
  program(join(bin, "sleep"), `
    case "$1" in
      7|10|20) echo "$1" >> "$ROOT/delays" ;;
      60) exec /bin/sleep 0.5 ;;
      *) exec /bin/sleep "$@" ;;
    esac
  `);
  program(join(bin, "sprite-env"), 'echo "$*" >> "$HOME/holds"');
  program(join(bin, "nohup"), `
    [[ $1 == setsid && $2 == bash ]]
    if [[ -e $ROOT/job-stubs ]]; then
      touch "$HOME/.bashrc"
      exec bash <(sed '/^prepare$/i source "$ROOT/job-stubs"' "$3")
    fi
    job=$(basename "$3" .sh)
    echo 'fixture output' > "$HOME/runs/$job.log"
    if [[ -e $ROOT/artifacts ]]; then
      tar czf "$HOME/runs/$job.artifacts.tar.gz" -C "$HOME/runs" "$job.log"
    fi
    echo "$JOB_EXIT" > "$HOME/runs/$job.exit"
  `);
  program(join(bin, "rsync"), String.raw`
    while [[ $1 != -e ]]; do shift; done
    host=$(printf '%s\n' "$3" "$4" | sed -n 's/^sprite@\([^:]*\):.*/\1/p')
    proxy=$(printf '%s' "$2" | sed -n "s/^ssh .* -o 'ProxyCommand=\(.*\)'$/\1/p" | sed "s/%h/$host/g")
    [[ -n $proxy && -n $host ]]
    sh -c "$proxy"
    if [[ -e $ROOT/no-rsync ]]; then exit 12; fi
    if [[ $3 == sprite@* ]]; then cp "$ROOT/$host/$(echo "$3" | cut -d: -f2-)" "$4"
    else cp -R "$3." "$ROOT/$host/bots/"; fi
    echo "Total transferred file size: 0 B"
  `);

  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env });
  git("init", "-q");
  writeFileSync(join(root, ".git/info/exclude"), "/bin/\n/custom path/\n/bots-*/\n/call.*/\n/calls\n/.local/\n");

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
    assert.equal(label, "remote");
    return { ...call, body, label, params, op: params[1] };
  });
  const flag = (name: string) => writeFileSync(join(root, name), "");
  const forks = () => calls().filter(({ args }) => args[1] === "fork").map(({ args }) => args[9]);
  return { root, bin, fly, jobs, golden, published, git, env, run, calls, scripts, flag, forks };
}

test("invalid options fail before calling flyctl", (t) => {
  const { run, calls, env } = fixture(t);
  for (const args of [["--grow", "0"], ["--reap", "-1"], ["--shards=0"], ["--shards="], ["--warm", "HEAD", "false"], ["--refresh", "--keep"], ["--targeted"], ["--warm", "--dirty"], ["--unknown"]]) {
    run(2, ...args);
  }
  assert.match(run(2, "--grow", "4"), /obsolete/);
  env.SPRITE_NAME = "bots-golden";
  assert.match(run(2, "HEAD", "true"), /SPRITE_NAME/);
  assert.deepEqual(calls(), []);
});

test("fake fly enforces both Sprites 2 exec limits in bytes and arguments", (t) => {
  const { env, fly } = fixture(t);
  const exec = (...args: string[]) => spawnSync(fly, [
    "sprites", "exec", "-o", "camelai", "-s", "probe", "--no-stdin", "--",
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

test("oversized worker scripts arrive on stdin within both exec argv limits", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-test-large-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runner = join(dir, "sprite-test");
  copyFileSync(script, runner);
  copyFileSync(join(dirname(script), "sprite-forks.py"), join(dir, "sprite-forks.py"));
  const padding = "# " + "x".repeat(48 * 1024);
  writeFileSync(join(dir, "sprite-test-core.sh"), readFileSync(core, "utf8")
    .replace(/^(read -r -d '' REMOTE <<'EOF'.*)$/gm, "$1\n" + padding));
  const { run, calls, scripts } = fixture(t, runner);
  run(0, "HEAD", "echo", "x".repeat(9000), ...Array<string>(140).fill("arg"));
  const requests = scripts();
  assert.deepEqual(requests.map(({ label, op }) => [label, op]), [["remote", "start"], ["remote", "poll"]]);
  assert.ok(Buffer.from(requests[0].params[3], "base64").toString().includes("x".repeat(9000) + " arg".repeat(140)));
  for (const { body } of requests) assert.ok(body.startsWith(padding + "\n"));
  for (const { args } of calls().filter(({ args }) => args[1] === "exec")) {
    const argv = args.slice(args.indexOf("--") + 1);
    assert.ok(argv.length <= 128);
    assert.ok(argv.every((arg) => Buffer.byteLength(arg) <= 8192));
  }
});

test("start retries, rsync falls back to tar, and a targeted job preserves argv and exit status", (t) => {
  const { flag, calls, scripts, run, env, root, forks } = fixture(t);
  flag("retry");
  flag("no-rsync");
  env.JOB_EXIT = "23";
  assert.match(run(23, "--targeted", "tests/a b.test.ts"), /tar, started[\s\S]*fixture output[\s\S]*exit 23/);
  const [name] = forks();
  const worker = join(root, name);
  const requests = scripts();
  assert.equal(requests.filter(({ op }) => op === "start").length, 2);
  assert.equal(readFileSync(join(root, "delays"), "utf8"), "10\n20\n7\n");
  assert.equal(calls().filter(({ args }) => args[1] === "proxy").length, 3);
  for (const { args } of calls()) assert.ok(args.every((arg) => Buffer.byteLength(arg) <= 8192));
  const [tar] = calls().filter(({ args }) => args[8] === "sh" && args[9] === "-c");
  const [start] = requests.filter(({ op }) => op === "start");
  const prefix = ["sprites", "exec", "-o", "camelai", "-s", name, "--stdin", "--"];
  assert.deepEqual(tar.args, [...prefix, "sh", "-c", "cd ~/bots && tar xzf -"]);
  assert.equal(tar.stdin().readUInt16BE(0), 0x1f8b);
  assert.equal(readFileSync(join(worker, "bots/workerd/package-lock.json"), "utf8"), "{}");
  assert.deepEqual(start.args.slice(0, 10), [...prefix, "bash", "-c"]);
  assert.deepEqual(start.args.slice(11), ["remote", "4"]);
  const [dir, op, id, encoded] = start.params;
  assert.deepEqual([dir, op], ["bots", "start"]);
  assert.ok(encoded.length > 8192);
  const job = readFileSync(join(worker, "runs", id + ".sh"), "utf8");
  assert.equal(job, Buffer.from(encoded, "base64").toString());
  execFileSync("bash", ["-n"], { input: job, env });
  assert.match(job, /set -- node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests\/a\\ b.test.ts/);
  assert.match(job, /sprite-env keep-awake --for 5m/);
  assert.match(job, /sprite-env keep-awake --release/);
  assert.match(job, /systemctl restart docker.socket docker.service/);
  assert.match(job, /docker run -d --name sprite-test-pg/);
  assert.match(job, /== building workerd/);
  assert.deepEqual(calls().at(-1)?.args, ["sprites", "destroy", "-o", "camelai", "--yes", name]);
  for (const input of [Buffer.from(start.body), start.stdin().subarray(0, -1)]) {
    const partial = spawnSync("bash", start.args.slice(9), { env: { ...env, HOME: worker }, input });
    assert.equal(partial.status, 1);
    assert.match(partial.stderr.toString(), /incomplete sprite-test input/);
  }
});

test("failed cleanup leaves a receipt, --reap respects age and removes only that orphan once", (t) => {
  const { root, jobs, run, flag, calls, forks } = fixture(t);
  flag("fail-destroy");
  assert.match(run(1, "HEAD", "true"), /destroy/);
  const [name] = forks();
  const receipt = join(jobs, name + ".json");
  assert.ok(existsSync(receipt));
  const destroy = ["sprites", "destroy", "-o", "camelai", "--yes", name];
  assert.deepEqual(calls().filter(({ args }) => args[1] === "destroy").map(({ args }) => args), [destroy]);
  rmSync(join(root, "fail-destroy"));
  assert.ok(run(0, "--status").includes(name + " orphan"));
  const before = calls().length;
  run(0, "--reap", "1");
  assert.ok(existsSync(receipt));
  assert.equal(calls().length, before);
  run(0, "--reap");
  assert.equal(existsSync(receipt), false);
  run(0, "--reap");
  assert.deepEqual(calls().slice(before).map(({ args }) => args), [
    ["sprites", "info", "-o", "camelai", "-s", name, "--json"], destroy,
  ]);
});

test("cleanup preserves job failure and reap refuses active, kept, invalid and replaced forks", (t) => {
  const { root, jobs, env, run, flag, calls, forks } = fixture(t);
  flag("fail-destroy");
  env.JOB_EXIT = "23";
  run(23, "HEAD", "false");
  rmSync(join(root, "fail-destroy"));
  run(23, "--keep", "HEAD", "false");
  const [name, kept] = forks();
  const receipt = join(jobs, name + ".json");
  const saved = JSON.parse(readFileSync(receipt, "utf8"));
  assert.match(run(0, "--stats"), /active=0 kept=1 orphan=1/);
  const before = calls().length;
  for (const change of [{ pid: process.pid }, { org: "other" }, { host: "other-host" }, { golden: "other-golden" },
    { name: kept }, { keep: 0 }, { pid: -1 }, { id: "" }]) {
    writeFileSync(receipt, JSON.stringify({ ...saved, ...change }));
    run(0, "--reap");
    assert.ok(existsSync(receipt));
  }
  assert.equal(calls().length, before);
  writeFileSync(receipt, JSON.stringify(saved));
  writeFileSync(join(root, name, "id"), "replacement");
  assert.match(run(1, "--reap"), /ID changed/);
  assert.deepEqual(calls().slice(before).map(({ args }) => args), [
    ["sprites", "info", "-o", "camelai", "-s", name, "--json"],
  ]);
  assert.ok(existsSync(receipt));
  assert.ok(existsSync(join(jobs, kept + ".json")));
});

test("a fork 429 shares Retry-After, exhausts a zero wait budget and never earns a receipt", (t) => {
  const { jobs, run, flag, calls, forks } = fixture(t);
  flag("limited");
  assert.match(run(75, "HEAD", "true"), /SPRITE_WAIT_MINUTES/);
  const { creates, checkpoints, until } = JSON.parse(readFileSync(join(dirname(jobs), "rate.json"), "utf8"));
  assert.equal(creates.length, 1);
  assert.deepEqual(checkpoints, creates);
  assert.ok(until - creates[0] >= 2);
  assert.equal(forks().length, 1);
  assert.equal(existsSync(join(jobs, forks()[0] + ".json")), false);
  assert.deepEqual(calls().filter(({ args }) => ["destroy", "exec", "proxy"].includes(args[1])).map(({ args }) => args),
    [markerArgs("bots-golden", "read")]);
});

test("429 without Retry-After backs off exponentially and retries the exact fork", (t) => {
  const { jobs, env, run, flag, calls, forks } = fixture(t);
  flag("backoff");
  env.SPRITE_WAIT_MINUTES = "1";
  run(0, "HEAD", "true");
  const [name] = forks();
  assert.deepEqual(forks(), [name, name, name]);
  const { creates, checkpoints } = JSON.parse(readFileSync(join(dirname(jobs), "rate.json"), "utf8"));
  assert.equal(creates.length, 3);
  assert.deepEqual(checkpoints, creates);
  assert.ok(creates[1] - creates[0] >= 1);
  assert.ok(creates[2] - creates[1] >= 2);
  assert.deepEqual(calls().filter(({ args }) => args[1] === "destroy").map(({ args }) => args.at(-1)), [name]);
});

test("two local clients share the last create slot and forks also respect the checkpoint window", async (t) => {
  const { root, jobs, env, run, forks } = fixture(t);
  mkdirSync(jobs, { recursive: true });
  const path = join(dirname(jobs), "rate.json");
  const now = Date.now() / 1000;
  // An old reservation must drop out, leaving exactly one of ten slots free.
  writeFileSync(path, JSON.stringify({ creates: [now - 61, ...Array(9).fill(now)], checkpoints: [] }));
  const client = () => new Promise<number>((resolve, reject) => {
    execFile("bash", [script, "HEAD", "true"], { cwd: root, env, timeout: 10_000 }, (error, stdout, stderr) => {
      if (error && error.code !== 75) reject(new Error(error.message + stdout + stderr));
      else resolve(error ? 75 : 0);
    });
  });
  assert.deepEqual((await Promise.all([client(), client()])).sort(), [0, 75]);
  assert.equal(forks().length, 1);
  const { creates, checkpoints } = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(creates.length, 10);
  assert.deepEqual(checkpoints, [creates.at(-1)]);
  writeFileSync(path, JSON.stringify({ creates: [], checkpoints: Array(30).fill(Date.now() / 1000) }));
  assert.match(run(75, "HEAD", "true"), /SPRITE_WAIT_MINUTES/);
  assert.equal(forks().length, 1);
});

test("PATH and ~/.fly/bin/fly discovery, JSON list, status and stats", (t) => {
  const { env, root, bin, fly, run, calls } = fixture(t);
  delete env.FLY_BIN;
  env.SPRITE_ORG = "fixture-org";
  symlinkSync(fly, join(bin, "fly"));
  assert.match(run(0, "--stats"), /bots-golden v7 [a-f0-9]{40}\nactive=0 kept=0 orphan=0/);
  const list = ["sprites", "list", "-o", "fixture-org", "--prefix", "bots-golden", "--json"];
  const read = markerArgs("bots-golden", "read", "fixture-org");
  const checkpoints = ["sprites", "checkpoint", "list", "-o", "fixture-org", "-s", "bots-golden", "--json"];
  mkdirSync(join(root, ".fly/bin"), { recursive: true });
  renameSync(join(bin, "fly"), join(root, ".fly/bin/fly"));
  assert.match(run(0, "--status"), /bots-golden v7 [a-f0-9]{40}/);
  run(0, "--reap", "30");
  assert.deepEqual(calls().map(({ args }) => args), [list, read, checkpoints, list, read, checkpoints]);
  env.FLY_BIN = join(root, "missing");
  assert.match(run(2, "--status"), /install flyctl/);
  assert.match(run(0, "--help"), /FLY_BIN/);
});

test("provision once and publish the marker captured in a comment-free checkpoint after successful setup", (t) => {
  const { run, golden, published, calls, scripts, git, env, flag } = fixture(t);
  rmSync(golden, { recursive: true });
  assert.match(run(1, "HEAD", "true"), /--warm/);
  assert.deepEqual(calls().map(({ args }) => args[1]), ["list"]);
  assert.match(run(0, "--warm", "HEAD"), /bots-golden v1 ready/);
  const sha = git("rev-parse", "HEAD").toString().trim();
  const commands = calls().map(({ args }) => args);
  assert.deepEqual(commands[2], ["sprites", "create", "-o", "camelai", "--skip-console", "--label", "sprite-test-bots", "bots-golden"]);
  assert.deepEqual(commands[4], ["sprites", "proxy", "-o", "camelai", "-s", "bots-golden", "--ssh"]);
  assert.deepEqual(scripts().map(({ op }) => op), ["begin", "start", "poll", "end"]);
  const job = Buffer.from(scripts()[1].params[3], "base64").toString();
  assert.match(job, /^id=\S+ warm=1 /);
  assert.match(job, /set -- true\n/);
  assert.match(job, /apt-get install -y -qq xz-utils inotify-tools/);
  assert.match(job, /latest-v24\.x/);
  assert.match(job, /npm ci --silent/);
  assert.match(job, /docker image inspect postgres:16-alpine.*\n  \[ "\$warm" = 0 \] \|\| return 0/);
  const first = readFileSync(published, "utf8").trim();
  assert.match(first, new RegExp("^v1 " + sha + " [a-f0-9]{32}$"));
  assert.equal(readFileSync(join(golden, "snapshot-v1"), "utf8"), first + "\n");
  const owner = scripts()[0].params[2];
  const create = commands.findIndex((args) => args[1] === "checkpoint" && args[2] === "create");
  assert.deepEqual(commands.slice(create - 2, create + 3), [
    ["sprites", "checkpoint", "list", "-o", "camelai", "-s", "bots-golden", "--include-auto", "--json"],
    [...markerArgs("bots-golden", "seal"), owner, first],
    ["sprites", "checkpoint", "create", "-o", "camelai", "-s", "bots-golden", "--json"],
    ["sprites", "checkpoint", "list", "-o", "camelai", "-s", "bots-golden", "--json"],
    [...markerArgs("bots-golden", "publish"), owner, first],
  ]);
  env.JOB_EXIT = "7";
  run(7, "--refresh");
  assert.equal(readFileSync(join(golden, "version"), "utf8").trim(), "1");
  assert.equal(readFileSync(published, "utf8").trim(), first);
  env.JOB_EXIT = "0";
  flag("no-version");
  assert.match(run(0, "--refresh"), /bots-golden v2 ready/);
  const second = readFileSync(published, "utf8").trim();
  assert.match(second, new RegExp("^v2 " + sha + " [a-f0-9]{32}$"));
  assert.notEqual(second.split(" ")[2], first.split(" ")[2]);
  assert.equal(readFileSync(join(golden, "snapshot-v2"), "utf8"), second + "\n");
  assert.equal(run(0, "--status").trim(), "bots-golden v2 " + sha);
  assert.equal(calls().filter(({ args }) => args[1] === "create").length, 1);
  assert.ok(calls().every(({ args }) => !["fork", "destroy"].includes(args[1])));
});

test("a wrong org, unmarked sprite, competing refresh or missing checkpoint never authorizes a job", (t) => {
  const { run, root, golden, flag, calls, scripts } = fixture(t);
  flag("wrong-org");
  assert.match(run(1, "--warm"), /different organization/);
  rmSync(join(root, "wrong-org"));
  writeFileSync(join(golden, "label"), "someone-else");
  assert.match(run(1, "--warm"), /refusing/);
  assert.match(run(1, "HEAD", "true"), /refusing/);
  writeFileSync(join(golden, "label"), "sprite-test-bots");
  writeFileSync(join(golden, "version"), "0");
  assert.match(run(1, "HEAD", "true"), /published checkpoint v7 missing/);
  symlinkSync("another", join(golden, ".sprite-test-refresh"));
  assert.match(run(1, "--refresh"), /another refresh/);
  assert.deepEqual(scripts().map(({ op }) => op), ["begin"]);
  assert.ok(calls().every(({ args }) => ["list", "checkpoint", "exec"].includes(args[1]) && args[2] !== "create"));
});

test("resolver requires a valid on-disk marker even when a checkpoint has a convincing comment", (t) => {
  const { flag, published, run, forks } = fixture(t);
  flag("decoys");
  const record = readFileSync(published, "utf8");
  assert.equal(run(0, "--status").trim(), "bots-golden v7 " + "a".repeat(40));
  rmSync(published);
  assert.match(run(1, "HEAD", "true"), /missing or invalid checkpoint marker/);
  for (const invalid of ["v7", record.replace("a", "x"), record.replace("b", ""), record + "extra"]) {
    writeFileSync(published, invalid);
    assert.match(run(1, "HEAD", "true"), /invalid checkpoint marker/);
  }
  writeFileSync(published, record.replace("v7", "v100"));
  assert.match(run(1, "HEAD", "true"), /published checkpoint v100 missing/);
  assert.deepEqual(forks(), []);
});

test("failed and unexpected checkpoint creates leave the prior publication usable across clients", (t) => {
  const { root, flag, published, run, calls } = fixture(t);
  const prior = readFileSync(published, "utf8");
  flag("fail-checkpoint");
  assert.match(run(1, "--refresh"), /operation_timeout/);
  assert.equal(readFileSync(published, "utf8"), prior);
  rmSync(join(root, "fail-checkpoint"));
  flag("gap");
  assert.match(run(1, "--refresh"), /could not verify new checkpoint v8/);
  assert.equal(readFileSync(published, "utf8"), prior);
  // Fly now lists v7 and v9, with no comments. Neither list order nor the
  // unconfirmed v8 marker on the golden can change the version selected.
  run(0, "HEAD", "true");
  assert.equal(calls().find(({ args }) => args[1] === "fork")?.args[7], "v7");
  rmSync(join(root, "gap"));
  assert.match(run(0, "--refresh"), /bots-golden v10 ready/);
});

test("an interrupted marker write or ambiguous create cannot publish a checkpoint", (t) => {
  const { root, run, flag, published, calls } = fixture(t);
  const prior = readFileSync(published, "utf8");
  flag("drop-seal");
  assert.match(run(1, "--refresh"), /could not confirm checkpoint marker seal/);
  assert.ok(calls().every(({ args }) => args[2] !== "create"));
  rmSync(join(root, "drop-seal"));
  flag("drop-publish");
  assert.match(run(1, "--refresh"), /could not confirm checkpoint marker publish/);
  assert.equal(readFileSync(published, "utf8"), prior);
  rmSync(join(root, "drop-publish"));
  flag("no-version");
  flag("concurrent");
  assert.match(run(1, "--refresh"), /could not verify new checkpoint v9/);
  assert.equal(readFileSync(published, "utf8"), prior);
  assert.match(run(0, "--status"), /bots-golden v7/);
});

test("a fork with the wrong marker nonce is destroyed before sending the checkout", (t) => {
  const { run, calls, flag, forks } = fixture(t);
  flag("wrong-nonce");
  assert.match(run(1, "HEAD", "true"), /does not contain the published checkpoint marker/);
  const [name] = forks();
  assert.deepEqual(calls().slice(4).map(({ args }) => args), [
    markerArgs(name, "verify"),
    ["sprites", "info", "-o", "camelai", "-s", name, "--json"],
    ["sprites", "destroy", "-o", "camelai", "--yes", name],
  ]);
});

test("a fork response containing status and vm_id needs a sprite ID from info before use", (t) => {
  const { run, flag, jobs, forks, calls } = fixture(t);
  flag("vm-only");
  run(0, "--keep", "HEAD", "true");
  const [name] = forks();
  assert.deepEqual(calls()[4].args, ["sprites", "info", "-o", "camelai", "-s", name, "--json"]);
  assert.deepEqual(calls()[5].args, markerArgs(name, "verify"));
  assert.equal(JSON.parse(readFileSync(join(jobs, name + ".json"), "utf8")).id, "id-" + name);
});

test("ambiguous creation waits for a new explicit refresh, and fork collisions never authorize cleanup", (t) => {
  const { run, root, golden, flag, calls } = fixture(t);
  rmSync(golden, { recursive: true });
  flag("timed-out");
  assert.match(run(1, "--warm"), /operation_timeout/);
  assert.deepEqual(calls().map(({ args }) => args[1]), ["list", "create"]);
  rmSync(join(root, "timed-out"));
  run(0, "--refresh");
  const before = calls().length;
  flag("collision");
  assert.match(run(1, "HEAD", "true"), /already_exists/);
  run(0, "--reap");
  assert.deepEqual(calls().slice(before).map(({ args }) => args[1]), ["list", "exec", "checkpoint", "fork"]);
  assert.deepEqual(calls()[before + 1].args, markerArgs("bots-golden", "read"));
});

test("each shard gets a unique fork of the same checkpoint and downloads artifacts before destroy", (t) => {
  const { run, calls, scripts, flag, forks, root, env } = fixture(t);
  flag("artifacts");
  env.SPRITE_SHARDS = "2";
  const output = run(0, "--artifacts=out", "--output=results");
  const names = forks();
  assert.equal(names.length, 2);
  assert.equal(new Set(names).size, 2);
  assert.equal(calls().filter(({ args }) => args[1] === "checkpoint").length, 1);
  const shards = new Set<number>();
  for (const name of names) {
    assert.match(name, /^bots-job-[0-9a-f]{24}$/);
    const commands = calls().map(({ args }) => args).filter((args) => args.includes(name));
    assert.deepEqual(commands[0], ["sprites", "fork", "-o", "camelai", "-s", "bots-golden", "--checkpoint", "v7", "--name", name, "--json"]);
    const proxy = ["sprites", "proxy", "-o", "camelai", "-s", name, "--ssh"];
    assert.deepEqual(commands[1], markerArgs(name, "verify"));
    assert.deepEqual(commands[2], proxy);
    assert.deepEqual(commands.slice(-3), [proxy, ["sprites", "info", "-o", "camelai", "-s", name, "--json"],
      ["sprites", "destroy", "-o", "camelai", "--yes", name]]);
    const start = scripts().find(({ args, op }) => args[5] === name && op === "start")!;
    const id = start.params[2];
    const shard = Number(id.split("-").at(-1));
    shards.add(shard);
    assert.ok(output.includes("[" + shard + "/2] fixture output"));
    assert.ok(Buffer.from(start.params[3], "base64").toString().includes("set -- bash scripts/sprite-checks " + shard + " 2\n"));
    assert.equal(readFileSync(join(root, "results/shard-" + shard, id + ".log"), "utf8"), "fixture output\n");
  }
  assert.deepEqual(shards, new Set([1, 2]));
});

test("--keep allows --fetch by exact name and leaves the retained fork alone on reap", (t) => {
  const { run, calls, flag, scripts, forks, root } = fixture(t);
  flag("no-id"); // flyctl can omit the nested sprite. Resolve its ID before use.
  flag("not-visible");
  assert.match(run(0, "--keep", "HEAD", "true"), /kept bots-job-/);
  const [name] = forks();
  const id = scripts()[0].params[2];
  assert.deepEqual(calls()[4].args, ["sprites", "info", "-o", "camelai", "-s", name, "--json"]);
  assert.deepEqual(calls()[5].args, calls()[4].args);
  assert.deepEqual(calls()[6].args, markerArgs(name, "verify"));
  run(2, "--fetch", name + "a", "runs/test.log");
  assert.match(run(0, "--fetch", name, "~/runs/" + id + ".log", "./saved.log"), /== fetched/);
  assert.deepEqual(calls().slice(-2).map(({ args }) => args), [
    ["sprites", "list", "-o", "camelai"], ["sprites", "proxy", "-o", "camelai", "-s", name, "--ssh"],
  ]);
  assert.equal(readFileSync(join(root, "saved.log"), "utf8"), "fixture output\n");
  run(0, "--reap");
  assert.ok(calls().every(({ args }) => args[1] !== "destroy"));
});

test("--dirty keeps secret changes off the fork and preserves the real index", (t) => {
  const { run, flag, git, root, forks } = fixture(t);
  flag("no-rsync");
  const excluded = [".env.private", ".dev.vars", "credentials.json", "workerd/secret.key", "id_ed25519", ".npmrc", "test.tfvars"];
  for (const path of excluded) writeFileSync(join(root, path), "fixture");
  git("add", "credentials.json");
  const index = git("write-tree");
  writeFileSync(join(root, "workerd/package-lock.json"), "edited");
  writeFileSync(join(root, "untracked.ts"), "new");
  const output = run(0, "--dirty", "HEAD", "true");
  const checkout = join(root, forks()[0], "bots");
  for (const path of excluded) {
    assert.ok(output.includes(path));
    assert.equal(existsSync(join(checkout, path)), false);
  }
  assert.equal(readFileSync(join(checkout, "workerd/package-lock.json"), "utf8"), "edited");
  assert.equal(readFileSync(join(checkout, "untracked.ts"), "utf8"), "new");
  assert.deepEqual(git("write-tree"), index);
});

test("a restart retries on its own fork, exhausted retries exit 137 and lost contact exits 69", (t) => {
  const { run, flag, scripts, env, calls, forks } = fixture(t);
  env.JOB_EXIT = "17";
  flag("restart");
  assert.match(run(17, "HEAD", "false"), /running it again.*retry 1 of 1/);
  const starts = scripts().filter(({ op }) => op === "start");
  assert.equal(starts.length, 2);
  assert.equal(starts[0].args[5], starts[1].args[5]);
  assert.notEqual(starts[0].params[2], starts[1].params[2]);
  env.SPRITE_RETRIES = "0";
  flag("restart");
  assert.match(run(137, "HEAD", "false"), /job died without an exit status/);
  flag("lost");
  assert.match(run(69, "HEAD", "true"), /lost contact/);
  assert.deepEqual(calls().filter(({ args }) => args[1] === "destroy").map(({ args }) => args.at(-1)), forks());
  assert.equal(forks().length, 3);
});

for (const [mode, marker, keep, slots] of [
  ["block", "polling", false, 2],
  ["slow-fork", "forking", false, 1],
  ["block", "polling", true, 1],
] as const) {
  test("Ctrl-C during " + marker + " exits 130 and " + (keep ? "keeps" : "destroys") + " confirmed forks", async (t) => {
    const { env, root, flag, forks, calls } = fixture(t);
    flag(mode);
    const args = [script, "--shards=" + slots, ...(keep ? ["--keep"] : []), "HEAD", "true"];
    const child = spawn("bash", args, { cwd: root, env, timeout: 8_000 });
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const deadline = Date.now() + 4_000;
    const ready = () => existsSync(join(root, marker)) &&
      (mode !== "block" || readFileSync(join(root, marker), "utf8").trim().split("\n").length === slots);
    while (!ready() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    child.kill("SIGINT");
    assert.equal(await closed, 130);
    assert.ok(ready());
    assert.equal(forks().length, slots);
    if (keep) {
      assert.ok(calls().every(({ args }) => args[1] !== "destroy"));
      const last = calls().at(-1)!;
      assert.deepEqual(last.stdin().toString().split("\0").slice(1, 3), ["bots", "stop"]);
    } else {
      const destroyed = calls().filter(({ args }) => args[1] === "destroy").map(({ args }) => args);
      assert.deepEqual(destroyed.sort(), forks().map((name) => ["sprites", "destroy", "-o", "camelai", "--yes", name]).sort());
      for (const name of forks()) assert.ok(existsSync(join(root, name, "destroyed")));
    }
  });
}

test("the detached job prepares dependencies, starts Postgres only on forks, runs argv and rejects empty tests", (t) => {
  const { root, run, forks, golden } = fixture(t);
  // Exercise the generated job itself. Isolate privileged setup, real installs,
  // /dev/shm cleanup and the TCP probe from the host running this fixture.
  writeFileSync(join(root, "job-stubs"), `
    setup() { echo setup >> "$HOME/setup"; }
    docker_up() { echo daemon >> "$HOME/setup"; }
    docker() { echo "docker $*" >> "$HOME/setup"; }
    node() { echo v24.0.0; }
    npm() { echo "npm $*" >> "$HOME/setup"; }
    repo_prepare() { echo repo_prepare >> "$HOME/setup"; }
    timeout() {
      if [[ $1 == -k ]]; then [[ $4 == bash && $6 == *"/dev/tcp/127.0.0.1/55432"* ]]
      else shift; "$@"; fi
    }
  `);
  run(0, "--warm");
  const setup = (home: string) => readFileSync(join(home, "setup"), "utf8");
  assert.match(setup(golden), /setup\ndaemon\ndocker image inspect postgres:16-alpine\nnpm ci .*\nrepo_prepare/);
  assert.doesNotMatch(setup(golden), /docker run/);
  const output = run(31, "--shards=2", "HEAD", "bash", "-c",
    'echo "ran $1 on $TEST_DATABASE_URL"; exit 31', "test", "shard {shard} of {shards}");
  for (const shard of [1, 2]) {
    assert.ok(output.includes("ran shard " + shard + " of 2 on postgres://postgres:test@127.0.0.1:55432/postgres"));
  }
  assert.equal(forks().length, 2);
  for (const name of forks()) {
    assert.match(setup(join(root, name)), /docker run -d --name sprite-test-pg .*PGPORT=55432.*postgres:16-alpine/);
    assert.match(readFileSync(join(root, name, "holds"), "utf8"), /^keep-awake --for 5m\n[\s\S]*keep-awake --release\n$/);
  }
  assert.match(run(1, "HEAD", "echo", "# pass 0"), /nothing ran, so this run fails/);
});
