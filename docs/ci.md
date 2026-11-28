# CI and deploys

Every push to main runs CI (.github/workflows/ci.yml). When CI passes, Deploy (.github/workflows/deploy.yml) rolls
the commit out to ECS. Nothing else gates a deploy: no PRs, no branch protection, no merge queue.

## The pipeline

The five CI checks start together in one matrix. Test and camelrun use `blacksmith-16vcpu-ubuntu-2404`;
web and e2e use `blacksmith-8vcpu-ubuntu-2404` for ready PRs from this repository and for main.
Branch dispatches use the same Blacksmith sizes. Draft and fork PRs use `ubuntu-latest`, with four
concurrent test files per shard. Marking a PR ready runs CI again on Blacksmith. Required job names stay the same.
New pushes cancel older runs on the same ref, including main. A failure cancels the other checks on PRs and
branch dispatches; main keeps all checks running to collect failures. Test parallelism stays at sixteen files per shard
on Blacksmith; browser checks still use two workers.

On main, a short GitHub-hosted lookup checks for `ci-tested-tree-<tree SHA>` artifacts from this repository's
successful PR or branch CI runs. Test shard 1 records the tree actually checked out (the merge tree on PRs),
not the PR head commit. The lookup requires the entire source CI run to have completed successfully under
`ci.yml`, and rejects fork sources, expired markers and main runs. Markers last 14 days. No match, unavailable
proof or an API failure runs all checks normally. The image build still starts immediately. A reused success
makes main's CI green, so the existing successful-CI Deploy trigger stays the gate. Manual deployments also
require a verified tested tree (including a successful main run); dispatch CI first if the proof has expired.

The lookup runs only on main; PR and branch checks have no extra prerequisite runner. A marker upload on shard 1
records proof without adding a separate certification job. Given main's measured 39% share of Blacksmith spend,
reusing every main tree would remove about 39% of that spend, plus savings from cancelled failed or superseded
runs. Actual savings scale with the fraction of main trees that match a recorded successful run.

Each sandbox consumer restores its own binary directly; no artifact job gates tests. The `v8-exec-v3` keys
separate OS, architecture, runner environment and repository. Binary keys hash the Rust sources (including
embedded JS), Cargo manifest/lock, toolchain and build configuration. The camelRun key also includes its resolved
checkout commit: leave `CAMELRUN_REF` unset to test floating `main` as a canary. Every new upstream commit
runs `cargo build --release --locked`; compatible Cargo dependencies can still be reused. Cargo registry/target
caches use the same repository/platform boundary and a lockfile/toolchain prefix. The action logs binary HIT/MISS,
the upstream revision, and the matched Cargo key. It saves immediately after building: the old post-job save
lost the second invocation's binary path, so camelRun kept rebuilding despite successful runs.
The test Postgres containers use tmpfs and disable durability only for disposable test data. Root dependencies
are cached by lockfile. Local tests still default to four concurrent files; `TEST_DATABASE_PER_FILE` enables
`scripts/test-worker-database.ts`, which accepts only loopback database hosts.

| job | what | about |
|---|---|---|
| test (1-2) | half of tests/*.test.ts each (`TEST_SHARD`, package.json, by file order), 16 files at once; each file gets its own database and role; test (1) also runs the root typecheck | ~1 min |
| web | web/: openapi.gen.ts up to date, typecheck, unit tests, the build | 45 s |
| camelrun | tests/camelrun-real.test.ts against camelRun's real server: qaml-ai/run checked out at floating `main` by default (`CAMELRUN_REF` can override it), its own Postgres schema, a fake model. A node (end-user credits on, as always) runs a bot's agent turn, its tool, ctx.ai and the post-deploy smoke through it, each charged to the owner's bot bucket. Elsewhere the test skips without `CAMELRUN_CHECKOUT` | ~1 min |
| e2e | web/'s `@smoke` Playwright tests and the production-build checks, against a mock-mode build served by `vite preview`; the whole browser suite runs nightly (browser-regression.yml) | 1 min |
| image | main only: builds the production image natively on an ARM64 runner and pushes it to ECR as `<sha:12>` | 1.3 min warm, 4 min cold |

The image job can't fail CI (`continue-on-error`). If it fails, Deploy builds the image itself, under QEMU, which
takes about 2 minutes longer.

Deploy runs on `workflow_run` once CI has passed on main. It skips a commit when production already runs a newer one.
It builds the image only when ECR doesn't have it yet, and then runs infra/ecs-deploy.sh. That script registers a task
definition revision for each service, rolls both services (new task first; the circuit breaker rolls back a failed
rollout) and waits for the new tasks to be healthy in the target group. The rollout takes about a minute: the task
start, then two health checks 10 s apart. infra/terraform/ecs.tf and alb.tf hold those settings. Then it waits (up to
10 minutes) for the post-deploy smoke at `/healthz/smoke` and fails when it failed (docs/operations/README.md, "Deploys").
After the smoke and gateway drain checks, it requires ECS to complete the requested revisions before reporting
success. A circuit-breaker rollback at either revision check exits 1 and emits an Actions error annotation; Deploy
propagates the failure. The script leaves rollback to ECS and never retries the failed revision.

## Docker on a sprite

`scripts/sprite-test` runs its Postgres in Docker, as CI does (`postgres:16-alpine`, a tmpfs data directory, durability
off, 1000 connections, a fresh container per run on port 55432), and a check that needs a container can use the same
daemon. The setup is the sprite-test core's (`scripts/sprite-test-core.sh`,
`docker_up`), the same on camelRun's pool; it runs once per sprite and again whenever its configuration changes.

A Sprite is a microVM without systemd whose root is already an overlay, its root has no `CAP_SYS_PTRACE`, and its kernel
has no `xt_socket`. So:

- Docker is Ubuntu's `docker.io` and `docker-buildx`, the daemon a Sprite service
  (`sprite-env services create docker --cmd /usr/bin/sudo --args /usr/bin/dockerd`: it starts at boot and restarts on a
  crash; `sprite-env services list` shows it), and the socket in the sprite user's group, so no `sudo docker`.
- `"storage-driver": "overlay2"` and `"features": {"containerd-snapshotter": false}`: the Sprite mounts a dedicated ext4
  at `/var/lib/docker`, while the image store Docker 29 prefers (`/var/lib/containerd`) would sit on the overlay root and
  fail with `overlayfs: maximum fs stacking depth exceeded`.
- The runtime is **runc 1.1.15** (from its release, checksum-checked), behind a wrapper whose `start` returns once the
  container's process runs. Measured on 2026-11-06 with plain, bridge and `--network container:<id>` containers:
  Ubuntu's runc 1.4 (and 1.2, 1.3) cannot start a container in another's network namespace (`open
  /proc/<pid>/ns/mnt: permission denied`); crun with `--cgroup-manager=disabled`, which this repo used until then, starts
  those but hangs every bridge container in `Created`; runc 1.1 runs both. Until a container's process starts, its init
  is not dumpable, so an exec in that window fails; the wrapper closes it.
- The default **bridge works**: `-p`/`-P`, outbound traffic, and `docker build` with `RUN` steps. Host networking works
  too, and the Postgres container uses it.

What still does not work, all for want of `CAP_SYS_PTRACE`:

- **No `docker exec` into a container whose process is not root**: `setns` fails (`error executing setns process`). The
  `postgres` image's server runs as uid 70, so probe readiness over TCP, never with `docker exec`.
- **A bridge container whose image starts as non-root** (`USER`, `-u`) does not start (`bind-mount /proc/<pid>/ns/net
  -> /var/run/docker/netns/...: permission denied`); use `--network host` for one. Images that start as root and drop
  privileges, like `postgres`, are fine.
- **No resource limits** that bite: the Sprite's cgroup is threaded, so `--memory` and `--pids-limit` do not hold.
- **No iptables `-m socket`** inside a container (no `xt_socket`).

What it costs, measured on a pool sprite (Ubuntu 26.04.1, kernel 6.12.115-fly, Docker 29.1.3, 8 vCPU):

- **`/var/lib/docker` is an nbd-backed ext4**: about 28 MB/s of synced writes against about 1.2 GB/s on the Sprite's own
  overlay, so image pulls and layer writes are the slow part, and a database's data directory belongs on
  `--tmpfs /var/lib/postgresql/data`.
- Not a problem: `docker ps` 25-40 ms, a container start 0.4-0.8 s, `postgres:16-alpine` accepting connections about
  2 s after `docker run`, pulling that image about 11 s, container CPU identical to the Sprite's own.
- A checkpoint restore does not roll back images (`/var/lib/docker` is a separate volume); pull them again.

## Devbox tests (retired)

`camel-devbox` was an Azure VM (`vm-miguel-f8as-v7`, `Standard_E16as_v7`, 1 TB) that ran the full pass over SSH. It was
retired on 2026-11-05 once the sprites pool could run the same work:

- `scripts/devbox-test` and `scripts/devbox/ci-run` are deleted; `scripts/sprite-test` is the full pass now, as shards
  across six sprites (the `camel-bots-sprites` skill).
- The four self-hosted runners `camel-devbox-ci-1..4` (org `qaml-ai`) were stopped, disabled and deregistered, so
  nothing can queue onto a machine that is not there.
- camelRun's rig there (`~/camelrun-ci`, a 10-minute soak loop) was stopped, and the whole disk is kept as the snapshot
  `vm-miguel-f8as-v7-os-btrfs-1tb-snap-20261105` in `rg-miguel-f8as-tailscale`. The VM, its disks, NIC, public IP, NSG
  and VNET are gone, and it is logged out of Tailscale.
- Anything still pointing at it is stale: `DEVBOX_HOST`, the `devbox`/`camel-devbox` entry in a personal `~/.ssh/config`,
  and the `ocdev`/`devbox-herdr` shell helpers.

## Timings

### Job deadlines (2026-11-04)

The last 30 CI runs (41836845094–41919351375) include cancelled hangs and failed tests. The p95 below uses
successful jobs only, split by runner; it includes setup and cleanup, not queue time. Small samples, especially
image/reuse, are not worst-case bounds. Test coverage and concurrency are unchanged.

| job | Blacksmith p95 (samples) | GitHub-hosted p95 (samples) | timeout |
|---|---|---|---|
| test (1) | 2m41s (14) | 20m00s (11) | 12 min (8 min of p95-margin plus a cold v8-exec build of about 4 min); 45 min on draft/fork PRs |
| test (2) | 2m28s (14) | 21m37s (7) | 12 min (8 min of p95-margin plus a cold v8-exec build of about 4 min); 45 min on draft/fork PRs |
| camelrun | 1m58s (8) | 4m20s (12) | 12 min (allows a cold build) |
| web | 44s (14) | 1m16s (15) | 4 min |
| e2e | 53s (14) | 1m36s (14) | 5 min |
| image | — | 1m30s (5, ARM64) | 10 min (also allows ~4 min cold builds) |
| reuse | — | 8s (5) | 2 min |

Draft/fork test shards genuinely need over 20 minutes at four concurrent files on `ubuntu-latest`; their deadline
is deliberately larger than before. The normal sixteen-file Blacksmith shards now stop after twelve minutes (a cold v8-exec build adds about four),
and a hung camelRun canary stops after twelve rather than thirty. The separate two-minute dependency-install
step deadline remains. The current shard p95s differ by only 13 seconds, so no files were moved.


From a push to the deploy finishing, as medians of recent main runs:

| | CI | Deploy | push to deployed |
|---|---|---|---|
| before (2026-10-09, 15 runs) | 8.1 min: web's Playwright step alone took 6.6 min, all 117 tests on one worker against the dev server | 3.2 min: the image build under QEMU 1.2-1.8 min, the rollout 68 s | 11.3 min (max 13.5) |
| after (2026-10-09, 7 runs) | 2.0 min: the test shards are the longest jobs; the image job takes 1.3 min warm and 4 min cold | 1.6-2.3 min: no build (the image is in ECR); the rollout is most of it, plus any wait behind the previous deploy | 4.4 min (3.7-5.2) |
| before (2026-10-17, 20 runs) | 5.0 min: the suite grew to two 4.6 min shards, and one preview-agents test waited 120 s for agent answers it ended only afterwards | 1.5 min | 6.5 min |
| after (2026-10-17, PR #322) | 3.4 min with three shards (one test: 1.8, 2.9 and 3.1 min), before the typecheck moved to the lightest | 1.5 min | ~5 min |

The 2026-10-19 branch trial ran the final two-shard Blacksmith setup in 75 s and 54 s, versus
332 s and 217 s on GitHub (four files per shard): means of 64.5 s and 274.5 s. These warm-cache
branch dispatches skipped the main-only image job and Deploy; they do not measure production deployment time.
[Blacksmith run](https://github.com/qaml-ai/camel-bots/actions/runs/39358025819),
[GitHub comparison](https://github.com/qaml-ai/camel-bots/actions/runs/39358030766).

### Smaller web and browser runners (2026-10-30)

Four successful main runs used 16 vCPUs for every check. Times below include job setup and cleanup;
slack is the time from that job finishing until the last CI job finished, including the image job.

| CI run | web | web slack | e2e | e2e slack | longest job |
|---|---|---|---|---|---|
| [41055147978](https://github.com/qaml-ai/camel-bots/actions/runs/41055147978) | 20 s | 116 s | 40 s | 96 s | test (1), 135 s |
| [40993978111](https://github.com/qaml-ai/camel-bots/actions/runs/40993978111) | 21 s | 78 s | 36 s | 65 s | test (1), 99 s |
| [40993118552](https://github.com/qaml-ai/camel-bots/actions/runs/40993118552) | 20 s | 59 s | 41 s | 38 s | test (1), 81 s |
| [40992309960](https://github.com/qaml-ai/camel-bots/actions/runs/40992309960) | 20 s | 68 s | 35 s | 54 s | image, 97 s |

These web/e2e jobs queued for 6-8 s and set up in 0-2 s. The latest logs show warm npm and Chromium caches:
about 56 MB and 280 MB, with restores under 2 s. Web's 68 unit-test files took 1.24 s; its remaining work is
sequential API generation, dependency installation, typecheck and build. E2e ran 17 smoke and 19 production-build
checks with two workers. This supports trying 8 vCPUs (32 GB RAM), while retaining 16 for both test shards and
camelrun's possible cold Rust build. CPU and peak-memory profiles were not available. Cache misses and future
suite growth can use the measured slack; these warm runs do not establish a worst-case bound.

[Supported labels](https://docs.blacksmith.sh/blacksmith-runners/overview) and
[pricing](https://www.blacksmith.sh/pricing) were checked on 2026-10-30. The published base x64 price is $0.004
per 2-vCPU minute; the docs describe proportional vCPU usage. Assuming proportional prices, 16 and 8 vCPUs
cost $0.032 and $0.016 per minute. With each job rounded up to a whole minute, and web/e2e each remaining under
60 s, the model saves $0.032 per full Blacksmith matrix: about 14-17% of these runs' Blacksmith compute cost.
If e2e crosses 60 s but web stays below it, savings fall to $0.016. Exact invoice rounding, organization discounts,
free credits and actual smaller-runner durations have not been verified; this is a conditional estimate, not a
measured bill reduction. Draft/fork runs and main runs reusing an earlier pass do not have these savings.

Before merging a sizing change, dispatch CI on its branch and compare web/e2e completion with the unchanged
test gate, checking cache status and queue time as well as job time. A draft PR's CI uses GitHub-hosted runners
and cannot validate Blacksmith sizing. Branch dispatches skip image and Deploy, so they establish check timing
only. Confirm push-to-deployed latency on subsequent main runs; if either smaller job sets the gate, restore
that matrix row to 16 vCPUs. Keep required checks and browser workers intact.

## When main is red

1. Find the failing job and test: `gh run list --workflow CI --branch main -L 5`, then
   `gh run view <id> --log-failed | grep -E "not ok|✘|Error|##\[error\]"`. In node's TAP output, `not ok N - <name>`
   is followed by `location:` and `error:`. For a Playwright test, the traces are in the run's
   `playwright-traces-<shard>` artifact (`npx playwright show-trace`).
2. Decide whether the test is broken or flaky. Was the commit before green, and does the failure follow the change?
   Rerun once: `gh run rerun <id> --failed`. A test that fails, then passes on the same commit, is flaky. Fix it
   before moving on. Don't just rerun until it passes.
3. Reproduce a flake under load. CI runners have 16 vCPUs and run sixteen files at once. Timing-based tests can still break
   when a process stalls:
   ```sh
   for i in {1..8}; do (while :; do :; done) & done   # 8 busy loops; kill them by PID afterwards
   for i in {1..20}; do TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres \
     AGENT_V8_EXEC=$PWD/sandbox/v8-exec/target/release/v8-exec \
     node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<file>.test.ts | grep -E "^# fail"; done
   ```
   For e2e: `cd web && npx playwright test <spec>:<line> --repeat-each=40 --workers=12`.
   Use Node 22, as CI does (under Node 23, node:sqlite fails preview-agents' "the test data, read"), and run
   `npm run build:native` once first (`npm test` runs it). On a machine with many cores, busy loops may never stall the
   test process long enough. Pausing it in bursts does: `kill -STOP` and `kill -CONT` on its process group, about 2 ms
   running and 60 ms stopped. That is how the builder-dm session flake below was reproduced.
4. Fix the cause, not the timeout. The usual causes so far:
   - measuring the wrong moment (a reply's arrival instead of the send);
   - a fixed wait for something to happen, where the test should wait for the thing itself;
   - a gateway session or connection kept from the start: on a busy runner the client resumes on a new connection, or,
     before it has handled READY, identifies again on a new session. Wait until it has handled READY (its heartbeats
     then carry a sequence), and send to where it is now. With one client on the fake, `FakeGateway.broadcast`. With
     several (app-e2e's own app), `broadcast` reaches all of them, so `dispatch` on that client's live connection,
     found by the token it identified or resumed with;
   - a short real time limit, TTL or heartbeat that a slow machine reaches by itself. Put the code's timers on the
     test's clock (`t.mock.timers.enable({ apis: ["setTimeout"] })`, then `tick`), or take the timer out of the test;
   - an e2e step racing the mock's pretend latency. Hold the mock call with `window.api`
     (e2e/mock-discord.ts, `MockWindow`) until the test is ready;
   - an e2e test on `page.clock.install()` alone: that clock follows real time, so the time the test's own steps take
     adds to its `runFor` and `fastForward`. Stop it with `pauseAt` (a time ahead of the page's clock) once the page no
     longer needs it running. Timers the page sets after that wait for `runFor` too;
   - a time the node worked out (`Date.now()`) checked against the database's `now()`. They are two clocks, a few ms
     apart when Postgres runs on another machine or in Docker on a Mac. Check it on the clock that set it: read
     `Date.now()` before and after the call, and expect the time between the two.
5. If the image job failed but CI is green, Deploy still ships: it builds the image itself. Look at the image job's
   log when you have time.
6. Deploy failed: `gh run view <id> --log-failed`. If the rollout rolled back (circuit breaker), the new task didn't
   become healthy. Its logs are in CloudWatch (infra/terraform/README.md). Redeploy any commit with
   `gh workflow run Deploy` from that commit, or locally with `infra/ecs-deploy.sh <tag>`.

## Test shards

`npm test` picks a shard's files with `scripts/test-shard.mjs` (`TEST_SHARD=i/n`): the longest file first, each to the
shard with the least work so far, from `tests/timings.json`. That file holds each test file's last measured wall time;
a file missing from it (new or renamed) counts as the median. Shard 1 is charged 75 s up front for the root typecheck
and the workerd verify it also runs. Every CI shard writes its times through `scripts/test-timings-reporter.mjs` and
uploads them as `test-timings-<shard>`. To refresh the file from a green run:

```sh
gh run download <run id> -p 'test-timings-*' -D /tmp/timings
node scripts/test-shard.mjs --update /tmp/timings/*/*.json
```

Before this (run 45736144066, 2026-11-26) Node's own `--test-shard` dealt files out by name over 16 shards, which took
221 to 718 s; the packed 20 shards each run about 300 s of tests.

## Slow tests

The test shards are the critical path, and one test sitting out a server-side wait can be half a shard. To list a
run's slowest tests:

```sh
gh run view <id> --job <job id> --log | awk '/ (not )?ok [0-9]+ - /{n=$0; getline; getline; if (/duration_ms/) {split($0,a,"duration_ms: "); print a[2]/1000, n}}' | sort -rn | head
```

A time just over a round number (60.2 s, 120.7 s) is usually a wait the code under test gives up on, not work. For
example, tests/preview-agents.test.ts, "an agent sees the test channel's images" (2026-10-17): the `preview` tool waits
up to `AGENT_ANSWER_WAIT_MS` (60 s) for the agent turn's answer, and the test ended each turn only after the tool
returned. It now ends the turn while the preview waits, and takes under a second instead of 120 s. tests/app-voice.test.ts's
`join()` waited 20 s for a voice op that a refused join never sends; it now stops once the command has replied.

## Integration fixture failures

- On 2026-11-04, main runs 41852202674 and 41882375191 reached the 30-minute job timeout in camelrun.
  The tests had failed in their first seconds: camelRun's newer codemode protocol was given camel-bots' v8-exec
  binary (`v8-exec takes one execute request`). CI now builds or restores each repository's binary separately;
  the fixture starts camelRun with the binary from its checkout. `CAMELRUN_V8_EXEC` overrides that path for
  testing a startup failure. The fixture registers cleanup before starting the server and drops its schema on a
  failed start, so a failure exits with its diagnostic instead of leaving the fake model listening until timeout.

## Flaky tests fixed

- web/src/pages/discord/bot/page/markdown.test.ts exceeded its 50 ms limit on the busy pool at 52.6 ms and 67 ms.
  Both cases passed alone. The test counts regex and string searches and how far `indexOf` scans as the input
  doubles. At 60,000 characters the parser's 6,000-character cut keeps all three counts bounded by the 6,000 case.
  A 1-second check at 6,000 characters still guards against backtracking inside a regex.

- web/e2e/discord-bot-page.spec.ts, "kit 2: keyboard only, a row's window…" (2026-11-22, on the dev server on a
  Mac): the Case window's record comes one mock call after it opens (30 ms with `fast`, about 90 ms there), and until
  then its cross is its only stop, so Radix's focus trap keeps Tab on it. The test's thirty Tabs took 66 ms and all
  landed before the footer did. The same on main: with the mock's wait made 300 ms, all thirty Tabs (about 170 ms) stay on the cross on both.
  The test now waits for the footer before it tabs to it.

- web/src/api/mock/pages-replay.test.ts (shard 1's web checks on the pool, 2 of 4 full runs on 2026-11-21): every
  test passed, then its vitest worker died with "Ineffective mark-compacts near heap limit" (SIGABRT). Not the
  recordings: web/src/api/mock/index.ts opened a listening BroadcastChannel when it loaded and never closed it. An
  open channel is a GC root, and its handler held that copy of the mock: its state and every module it imported. The
  test loads a fresh mock for each of its 487 tests (`vi.resetModules()`, then `import`), so every copy stayed. After
  a forced GC at each test the heap grew by about 4 MB a test, from 209 MB to 1,648 MB by test 377, where it crashed.
  A sprite's 8 GB gives a worker a 2,096 MB heap: a passing run on main peaked at 2,035 MB (2.2 GB RSS). GitHub's web
  runner has 32 GB, so twice the heap, and passed. A new copy of the mock now closes the one before it (kept under
  `Symbol.for("camel-bots:mock-installs")`; each browser tab has its own, so adds across tabs are unchanged). After a
  forced GC the heap stays at 210 MB through all 487 tests. Without one it peaked at 675 to 724 MB (0.80 to 0.88 GB
  RSS) in three runs, all passing. The heap limit is unchanged.

- tests/app-units.test.ts, the scheduler wake test (2026-11-17). An alarm was observed 539 ms late on a loaded
  pool machine. The 500 ms assertion included time waiting for the test process and Postgres. The test now advances
  the timer and database clocks together. With the next poll a minute away, it checks that each alarm wakes the
  scheduler at its exact deadline. It also checks the original deadline and firing time after a simulated outage.

- tests/templates-leveling.test.ts, "day one at 250000 rows" (#784's full run, once: "The statement ran longer than
  1000 ms"): not a slow query. Alone on a sprite its slowest statement is the reset batch, 47 to 124 ms. With 12
  copies at once on one sprite, origin/main failed 9 and 14 of 60 files in two runs, and the statements that ran out
  of time (counts, mostly) used 4 to 78 ms of CPU and a second of wall time: the disk was saturated (writeback up to
  320 MB/s, iowait up to 55%), the rig's database was on it, and the statement deadline (live's 1 s, guard.c) is
  wall-clock. The template rig keeps its database in /dev/shm now when it has a gigabyte free (CI's runners give it
  half their memory), and scripts/sprite-test gives the pool's sprites 2 GB (theirs is 64 MB). The limit and the guard
  stay live's. 0 of 60 failed in each of two runs at the same load, the slowest statement 347 ms (118 ms of CPU), with
  /dev/shm at 638 MB at most.

- web/e2e/discord-voice-announcement-mobile.spec.ts, "phone: penny's LiveBar wins; …" (#784's full browser run,
  once): the bar slides in for 300 ms and counts as visible from its first frame, so the test measured × while it was
  still moving (133 to 167 ms in on an idle sprite, up to 0.4 px between two reads). Its taps go 21.5 px from ×'s
  middle, inside a 22 px reach: on a busy machine the next step came later, the bar had moved up, and they missed.
  With 100 ms between measuring × and tapping round it, 9 of 10 runs failed. The test now waits for the bar's
  animations to end (`settled`) before measuring: 60 of 60 runs pass at 8 workers beside two full shards of 4, and 10
  of 10 with the 100 ms gap.

- tests/ops-retention.test.ts (the deleted bots, actives and bot_cohorts tests) and tests/ops-event-rollup.test.ts
  (left by #780): they made their rows on the database's clock, one statement at a time, and worked out the days they
  expected from `Date.now()`, while the rollups and tools read the database's clock themselves. A run across UTC
  midnight put the rows on one day and the checks on the next. With both clocks started just before midnight as each
  test began, the deleted bots and actives tests failed from 23:59:59.8, the event backfill at 23:59:59.8, and
  bot_cohorts, from Sunday into Monday (its weeks), at 23:59:59.95.
  `testDatabase({ now })` (tests/storage-helpers.ts) now stops a schema's clock: its own now() comes before Postgres's
  in the search path and is made before the migrations, so the tables' defaults, the code under test and the dashboard
  queries all read that moment. Every test in both files runs as of 23:59:59.9 UTC the day before (`lastTenth`), and
  passes with the clock started at each moment from 23:59:57 to 23:59:59.95, on a weekday and from Sunday into Monday.
  As that moment is never today, anything still reading Postgres's own clock would fail every run.

- web/e2e/discord-chat-server-copy.spec.ts, "the ⋯ menu names the server copied, …" (found in a kit 4 browser run,
  2026-11-11; 1 of 30 runs failed at `--repeat-each=30 --workers=6`, on origin/main as on the branch, each with
  "Target page, context or browser has been closed" at Authorize): the pretend Discord tab closes itself in the
  button's click handler, so the click sometimes can't return. The test now uses `authorize` (e2e/mock-discord.ts),
  which waits for the tab to close instead. At `--repeat-each=60 --workers=6` it passes 60 of 60.

- web/e2e/discord-bot-page.spec.ts, "the invite link: a server its app was in already doesn't count, and one added
  after it does" (found on main, 2026-11-11: 3 of 6 pool runs failed, then 5 of 6 at `--repeat-each=6 --workers=6`,
  always at line 735, the waiting line gone): the page was wrong, not the test. Add to Discord takes the servers its
  app is in as it opens from Discord's answer, and that answer was the bot page's own list, fetched as the page loaded
  and not asked for again for 15 seconds (the app's `staleTime`). The test adds the app to Dice Goblins just after the
  page loads. When the page's list came back first, the window opened on the old list, its next check found Dice
  Goblins, took it as just joined and moved on to picking a channel there. A person whose app joined a server in
  another tab in the 15 seconds before following the invite link saw the same. The window now asks Discord again as it
  opens (`useAppGuilds(…, fresh)`). 20 of 20 pass at `--repeat-each=20`, with 10 workers and with 20.

- tests/ops-retention.test.ts, "the bot rollup keeps bots' lives and days in use…" (a pool run started at 23:59:57 UTC,
  2026-11-11): its second rollup reads from 5 minutes (`ROLLUP_MARGIN_MS`) before where the first stopped up to now,
  and that span held midnight, so it read two UTC days where the test expects one. The test now runs as of one fixed
  moment, 23:59:59.9 UTC the day before: its rows, every rollup and the days it expects. `rollUpBots` and
  `rollUpEventDays` take that moment as `now`, and without it read the database's clock once as they start and work
  out every window from it; `rollUpEventDays` read `now()` in up to four statements, so a rollup running across
  midnight could pick its days on one date and their people on the next. With the second rollup moved 0.2 s later,
  past midnight, the test fails as it did on the pool.

- tests/ops-query-parity.test.ts (the same run): the test began just after midnight. Its check that the rollup keeps
  every person of every day compared ops_event_people with the raw events of every day before today, but the rollup
  leaves the last five minutes for inserts still in flight (the dashboard reads them raw), and in the first five
  minutes of a day those are the end of yesterday: people seen in yesterday's last second weren't kept yet. The check
  leaves those five minutes out now, and the rows, every rollup and the checks share one moment read once from the
  database (the dashboard queries read their own). With that moment at 00:00:01 UTC the old check fails as it did
  on the pool and the new one passes; at 23:59:59.9 UTC, the dashboards read after midnight, it passes too.

- web/e2e/secret-hosts.spec.ts, "an existing secret's requested policy is shown and only saved by its owner"
  (found on main, 2026-11-10: 8 of 20 runs failed at `--repeat-each=20 --workers=4`, always with `Cannot read
  properties of undefined (reading 'STRIPE_KEY')` at the first `stored()` check): the test pressed Save and went
  straight to `page.goto`. The mock's `setBotSecret` writes `secretHosts` to sessionStorage only after its latency
  (30 ms with `?fast`), so when the page unloaded first the save was lost and the bot had no `secretHosts`. The
  test now waits for the form to close, which the page does after the mock has written. No other test in the file
  leaves the page before a save has finished; each waits for its result first. The same 20 repetitions pass 100 of 100.

- tests/webhooks.test.ts, "hooks are scoped, rotate, …" (run 41932222908, 2026-11-04): webhook rate limits count
  per calendar minute of the database's clock, and the test's 31 requests (30 allowed, then a 429) crossed into the
  next minute, so the count started again and the 31st got a 202. Both burst tests now start with at least 10
  seconds left in the minute (`roomInMinute`). Started at :56, the test waits for the new minute and passes.

- tests/templates-character.test.ts, composition and memory behavior (run 41898657353, 2026-11-04):
  its correctness check inherited the production typechecker's 15-second wall deadline while sharing the runner
  with three other files. It now gets 60 seconds for a single check, without retries. The catalogue and the
  character's separate cold/warm timing test continue to enforce performance budgets; production stays at 15 seconds.
  Stopping the first typecheck worker for 17 seconds reproduced the old failure; the same pause passes now.

- tests/rolling-deploy.test.ts (run 41898577287, 2026-11-04): its continuous 20-message/second producer
  outran execution on a slow runner and triggered intentional `bot_overloaded` shedding. It now keeps at most
  eight messages awaiting a reply while retaining the same rate ceiling, overlap, handoff and delivery checks.
  With each reply delayed 500 ms, the old producer shed messages and failed; the bounded producer passed twice.
  Cleanup stops and joins the producer before closing the nodes.

- tests/templates.test.ts, catalogue checks (runs 41893890571 and 41894262519, 2026-11-04): half the catalogue
  shared a 180-second deadline. Individual typechecks passed, but their cumulative work exceeded the deadline
  on a draft PR runner. Each catalogue entry now has its own test, with the same timeout, warning, command,
  bundle and typecheck checks. The file still runs sequentially through the same sandbox pool.

- tests/discord-host-messages.test.ts, the DM rate wait (run 41893906700, 2026-11-04): the first HTTP send
  consumed part of a 300 ms window, so a slow send left less than the asserted 250 ms of limiter wait. A 125 ms
  stall during that send reproduced it in three of three trials. The test now advances its clock only after the
  second DM reaches the real limiter, and checks the recorded wait on the same clock. Its REST client is separate
  so fake-time rate timestamps cannot leak into later tests. Three stalled trials and the full 31-test file pass.

- web/e2e/ops-page.spec.ts, Growth (nightly run 41787060205, 2026-11-04): one test toured four independent
  dashboard flows under a single 30-second deadline. The failing trace reached a final click with only 174 ms
  left. With eight CPU busy loops and four browser workers it timed out in five of eight runs. Split the flows
  into independent tests, retaining every assertion and the existing timeout. All sixteen repetitions passed
  under the same load after the split, and all sixteen passed without added load.

- `tests/templates-welcome.test.ts`, batch scenario (found in the bot-config Sprites run, 2026-11-04):
  the join-log timer can become due during the joins and post in the same alarm as the welcome flush.
  Reading only the next alarm missed that post. The test now makes both timers due in order and checks
  both alarms together. This reproduces the old failure without sleeps and still requires exactly one wave line.

- web/src/api/mock/ops.test.ts and tests/discord-apps.test.ts (main runs 40047518351 and 40035225558,
  2026-10-23/24): the web mock records bot activity from four UTC days ago, but groups go-live dates by Monday.
  On Saturday and Sunday every cohort can start before recording, so requiring a non-minimum row was wrong.
  The tests now freeze Date before the cached mock rows are built; a date matrix checks Friday through Monday,
  including both weekend midnights and the failing 00:57 UTC time. The mock is unchanged. The node failure was a
  race, not a date boundary: a ready app's token probe got a 401, whose background marking could finish after
  checkGone and start a second lookup. The explicit probe now has no background 401 callback; checkGone owns its
  result. Holding that callback until after checkDue reproduced the duplicate lookup before the fix. The node
  tests freeze Date and SQL now() at five dates, cross midnight by two minutes without a recheck, and advance
  25 hours to make the daily check due; the normal clock case stays.
  Web: 11/11; node file: 29/29, with Postgres and no skips; both typechecks passed.

- web/e2e/discord-create-app.spec.ts, "the preview plays the four scenes once, rests on Commands, and a clicked tab
  plays its scene" (found on origin/main 822b8f8f, 2026-10-21: 21 of 24 runs at 12 workers beside 160 busy loops):
  `page.clock.install()` leaves the page's clock following real time, and `runFor` only adds to it. So step 2's preview
  also played on for as long as the test's own steps took, and on a busy machine that is seconds: the tour had moved
  past the scene the test expected (DMs where it expected Profile, or past Chatting while it picked the cards). With a
  real 3 s wait between two `runFor` calls and no load, the page's clock moved 18.0 s for 15 s of `runFor`, and the test
  failed 3 of 3. The tour's tests now stop the clock (`pauseAt`) on step 1, before Continue starts the preview, so only
  `runFor` moves the scenes. Until then it runs: the mock's answers and Continue's settling wait on timers. Measured
  again beside 160 busy loops (load average up to 530), the test failed 23 of 24 before and passed 24 of 24 after, and
  the whole file passed 192 of 192. The other three clock tests passed 72 of 72 under that load before and after, but
  two depend on the same drift: with 2.5 s and 6 s of real time forced in, "plays it again from its start" and "pointing
  at the preview" failed 3 of 3 each before and pass 3 of 3 now. The reduced-motion test keeps a running clock: nothing
  plays there, and Radix's tabs move focus on an arrow key in a `setTimeout`, which a stopped clock never fires. The
  product is unchanged.

- web/e2e/discord-create-mobile.spec.ts, "a double tap on Continue goes one step, and never makes the bot" (a
  reviewer's local runs, 2026-10-21, load average about 200: 9 of 20 on main, 5 of 20 with PR #488): the test tapped
  twice, 120 ms apart by its own clock. Under load the test process stalled in that wait. In the failing runs the taps
  reached the page 530 ms and 4.5 s apart, after the flow's 400 ms guard had ended, so the second tap (click count 1)
  made the bot. The test now sets each tap's time: CDP touches with a timestamp, which the page gets as
  event.timeStamp, 120 ms apart. It sends the second tap only once the next step is up and settled, as a phone too
  busy to handle it sooner would. That found a real fault. The guard was a timer from the step change, checked when
  the page handled the press, so a second tap handled late went through: on step 1 it skipped step 2. ("Name your bot"
  was safe, because Create also ignores a click with a click count above 1.) The guard now uses the time the press was
  made: Back and Continue ignore a press whose event.timeStamp is within 400 ms of the step changing, or of a change
  being asked for. The timer now only sets aria-disabled. After the page has handled the second tap, the test checks
  the address and that the mock server was never asked to make a bot, with no sleeps. The new test failed 5 of 5
  against the old guard. Under 160 busy loops on 14 cores (load average 400-530), the old test failed 21 of 60
  against the old code, and the new one passed 60 of 60.

- web/e2e/discord-chat-layout.spec.ts, "a button opens the manifest's form" (local runs for PR #488, 2026-10-21: 1 of
  9): the test channel finds a button's form in the manifest it fetched, which is the saved code's. camel-builder tries
  /rules on its draft before it saves, so the "Apply to be a mod" button showed about 140 ms before the save and the
  page's new fetch. A click in that window got "“Apply to be a mod” opens the form "apply", which the manifest doesn't
  have", and no form. The test now waits for the save. The test channel, when a button's form isn't in its manifest,
  now waits for the fetch under way (or fetches again) before saying so: in production the check bundles and
  typechecks, so a person could hit the false error for longer. Under 14 busy loops the old test failed 1 of 60 runs;
  the fixed one passed 280 of 280. A new test holds the manifest check until after the click: it failed 3 of 3 against
  the old test channel and passes now.

- tests/builder-dm.test.ts, the DM context block (main run #1279, 2026-10-21): the fixture inserted a bot's
  message at Postgres's sub-millisecond `now()`, then immediately sent a Discord DM with a whole-millisecond
  timestamp. The message could fall after the DM's cutoff, so the expected context was absent and `prompted`
  timed out. The fixture now dates the prior message one second earlier on the node's clock. Forcing a DB
  timestamp 20 ms ahead reproduced the timeout; the corrected fixture passed five consecutive targeted runs.
  No sleeps or retries were added; production behavior is unchanged.

- tests/app-units.test.ts, "#198: a bot whose own app is down" (a full local `npm test`, 2026-10-20: 300.004 s for a
  300 s schedule): claimDue works a schedule's next time out on the node's clock, and the test measured it against the
  database's `now()`. Postgres in Docker on a Mac keeps the VM's time, about 1 ms behind the Mac's here, so when the
  queries ran fast the time looked further off than it was. On CI's Linux runners the container shares the runner's
  clock. The test now checks `next_at` against `Date.now()` read before and after the claim. With the node's clock
  moved 4 ms ahead, the old test failed 17 of 20 runs (20 of 20 at 20 ms); the new one passed 80 of 80 at those skews
  under 8 busy loops, and the whole file 25 of 25. The code is unchanged: a node whose clock is behind the database's
  can claim a cron time twice, but both claims have the same inbox key (`schedule:<bot>:<name>:<scheduledAt>`), so it
  runs once.

- tests/community-card.test.ts, "the shown bucket" (main 0ad27fe6, 2026-10-20): the first action on a card writes two
  ops events, community_card_eligible and the action's own, without waiting for either. They race on the pool, so
  shown could get the lower id, and the test read the events by id. Nothing reads these events in order, so the test
  now reads them by kind. 5 of 10 runs failed before; 20 of 20 pass now. With the server forced to write shown first,
  the fixed test passed 5 of 5 and the old one failed 3 of 3.

- `get-help.spec.ts`, wrong email code (2026-10-20): `requestAnimationFrame` could focus before React committed
  the cleared digits. `focusCode` then read six full DOM inputs and picked the last one. The reset now triggers a
  React effect after the commit. A regression forces the frame-before-commit ordering (3/3 fail before the fix).
  The original email flow and the controlled regression each passed 30 repetitions with zero retries.

- web/e2e/discord-chat-panel.spec.ts, reactions (nightly, 2026-10-17 and 2026-10-20): removing a reaction
  finishes without a reply. The test looked for its trigger text, which appears only while the run is pending.
  It now waits for the completed no-reply result and checks that the reaction button is gone. The 2026-10-19
  account-menu failures were stale Privacy and Terms expectations, already fixed in #426.

- Blacksmith branch trial (2026-10-19): shared-intents' 50 ms fake heartbeat added IDENTIFYs unrelated to
  the 4014 intent test; it now uses an hour's heartbeat. issue-reports' 50 ms retry could run before the first
  attempt was asserted; the test now advances its retry clock explicitly. gateway-leases no longer lets a
  real 1.5 s heartbeat expire during setup: it expires the stopped member's row at the intended death.
  builder-agent holds a mount until the unrelated request completes, instead of requiring a reply within 400 ms.
  No test retries were added.

- tests/app-voice.test.ts, joining and leaving voice (2026-10-19): the fake gateway's 50 ms heartbeat could miss an
  ack under CI load and reconnect during the command. Joining then reported reconnecting, or leaving recorded the
  ended call without sending a gateway leave. The voice fixture now uses a 30 s heartbeat and requests one after
  READY to establish readiness without waiting for the random first beat. Dedicated missed-ack recovery tests keep
  the fast heartbeat; production gateway handling is unchanged.

- tests/app-deploy-safety.test.ts, "killed mid-handler": the reply and bot-event record can arrive before the inbox
  completion update. The test now waits for the inbox row to be done before checking its attempts and done_at.
  Delaying the completion update by 300 ms reproduced the failure; the fixed test passed 10 runs with that delay.

- tests/discord-gateway.test.ts, "identify spacing": it timed READY coming back rather than the identify going out. A
  slow first READY put the two READYs 129 ms apart against a 200 ms interval. Now it times when the queue releases
  each identify.
- web/e2e/discord-chat-draws.spec.ts, "a picture drawn for a bot on its own app" (found running the suite, 2026-10-14):
  it opened the page again as soon as the reply's last words showed. The mock keeps a turn once it ends, 30 ms later,
  so on a busy machine the page came back without it (7 of 24 runs at 6 workers, on main too). It now waits for the
  chat to be ready first; 24 of 24 passed.
- web/e2e/discord-bot-tabs.spec.ts, "Channels: a second click on ×": the mock answered the removal (180-400 ms) before
  the test clicked the row again, so the row was gone. The mock now holds that removal until the second click.
- web/e2e/discord-chat.spec.ts, the token cards: the tests filled in a token and then pressed Enter. The field checks
  a token itself 300 ms after typing stops, and on a busy machine the Enter arrived after that check had removed the
  field. The tests now let the field's own check run.
- tests/app-e2e.test.ts, "the counter bot under its own Discord app": it sent the mention on the connection the app
  first identified on. When the app's gateway had resumed on a new connection, that one had no session, and the
  dispatch crashed. Now it uses the app's live connection.
- tests/builder-dm.test.ts, every DM test at once (main, c1b8bc9): the node missed a heartbeat ack before it had handled
  READY, so it identified again on a second session. The test kept sending DMs to the first session, which was dead, and
  none of them arrived. The test now waits until the node has handled READY, and sends each DM to every session of the
  shard, as Discord does. The "Cannot use a pool after calling end on the pool" lines in that log come at teardown, and
  passing runs have them too.
- tests/builder-dm.test.ts, "a turn whose node died goes on from its row on another node" (PR #90, de12dab): a tick
  still under way on the crashed node renewed its lease after the test had let it run out. 74e67ec fixed this: crash
  now waits for that tick. Its test waited for any renewal blocked on a lock anywhere in the database, so a test file
  running beside it could stall it. It now waits for the renewal that its own lock blocks.
- tests/preview-agents.test.ts, "a preview's agent turn" (PR #90, ca783de): the delivery writes the run's outcome,
  then marks the turn delivered. The test read the turn's state as soon as the outcome showed, which can be before the
  turn is marked, so it got 'ended'. It now waits for 'delivered'.
- tests/app-e2e.test.ts, "the counter bot end to end on two nodes" (found after builder-dm's, not from a CI failure):
  it sent the mention to the fake gateway's first session. Had node A missed an ack before handling READY, as
  builder-dm's node did, that session was dead, and the mention waited for a resume of it that never came. Pausing the
  process in bursts while node A started failed it in 3 of 40 runs. The test now takes node A's session once its shard
  has handled READY, and still sends the mention after a forced resume; it passed 40 such runs. "The counter bot under
  its own Discord app" now also waits for the app to have handled READY on the connection it sends the mention on.
- tests/app-gateway-handoff.test.ts (found the same way): it took the session as soon as node A identified. Had node A
  identified again, it had no session to hand off when drained, and node B's connection was not the second. It now
  waits for node A to have handled READY, and finds node B's connection among those after the drain.
- Each of these five failed once its cause was forced, and passed with its fix. The forcing: the node's first READY
  and heartbeat acks dropped (builder-dm, app-e2e, app-gateway-handoff), nothing sent on the own app's first connection
  after its IDENTIFY (app-e2e's own app), 74e67ec reverted, and the turn's delivered mark held for 300 ms. Each file
  passed 20 runs under 8 busy loops.
- tests/discord-app-gateways.test.ts, "one connection per ready app" (PR #118, 2c6223d): the fake gateway asks for a
  heartbeat every 50 ms. A runner stalled that long had the client beat again before it read the ack, take the
  connection for a zombie and resume on a new one, and the test went on watching the first connection for the presence
  update. Nothing in that file is about heartbeats, so its fake now asks for none (an hour's interval); the handoff test
  learns that READY was handled by asking for a heartbeat (op 1). 10 of 80 runs failed with 16 copies beside 160 busy
  loops, and 5 of 5 with an ack dropped after the first message; 80 of 80 pass now. discord-gateway.test.ts's "identifies
  every shard" could count a second IDENTIFY the same way (1 of 30 under load, never on CI) and has no heartbeats either.
- src/discord/gateway.ts, found on the way: a presence set while a shard was between connections was dropped, and a
  RESUME carries none, so the bot kept its old status until its next IDENTIFY. It is now sent once the session is up
  again (discord-gateway.test.ts, "a presence set while the session is down").
- tests/build.test.ts, "typechecks run side by side" (main a903bd1, and two PR runs): the type bomb was to run out of
  its 512 MB before the 60 s time limit, and on a busy runner it took longer (21 s for the 128 MB one in the test
  before). Both tests now put the time limit on the test's clock (`t.mock.timers`): the memory test's never moves, and the
  side-by-side test ends the bomb by moving it once the other worker has answered. 22 of 24 runs failed with 12 copies
  beside 150 busy loops; 24 of 24 pass now, and the test takes 0.7 s, not 7.5.
- tests/discord-apps.test.ts, "checkGone" (main 210fe51): the fake's token reset drew two random digits, 1 time in 90
  the ones the token already ended with, so the old token still worked. #150 fixed it: a reset token is never an old one.
- tests/storage-ownership.test.ts, "a node that cannot renew its heartbeat" (two PR runs): a real 600 ms TTL, and a fixed
  700 ms for the fence to come. With a slow database the node fenced before it had taken the bot ("could not take
  ownership"). The heartbeat's timers now run on the test's clock under a 60 s TTL. With every statement held 300 ms it
  failed 5 of 5 before and passes 5 of 5 now.
- tests/app-alarms.test.ts, "date was set for 3153 ms" (one PR run): the alarms' times were checked against the moment
  before the command was sent, with 1.5 s to spare for it to run. They are set while the command runs, so the window is
  now from before it to after it. With the command held 1.7 s it failed 3 of 3 before and passes 3 of 3 now.
- tests/runtime.test.ts, "wall: a handler waiting past its time ends" (one PR run, 399 ms): it required the measured
  wall time to reach the 400 ms limit, but Node's timers keep a cached whole-millisecond clock and can fire a fraction
  of a millisecond early. The test now allows that millisecond.
- tests/ops.test.ts, "#198: the inbox's drops of a bot whose own app is down" (one PR run, ownAppDown 6 for 7): the
  test's rows were due at once, and the test's own node sweeps the inbox, so it could take a pending row and finish it
  before the watcher counted. The rows are now due in an hour. With a 6 s wait before the count it failed before and
  passes now.
- tests/templates.test.ts, tests/templates-trivia.test.ts and tests/templates-character.test.ts, the catalog's clean
  checks (PR run 41348790817, 2026-11-01, twice on the same commit): the typecheck budgets were 4 s warm and 8 s cold
  for a check whose real stop is 15 s, and a stalled runner measured the same template at 4209 and 4534 ms; the
  combined moderation+welcome+leveling+tickets+character bundle reached the check's own 15 s stop, which the test
  reported as a problem (`: It ran past 15 s`). The budgets are now `TYPECHECK_WARM_MS` 6 s and `TYPECHECK_COLD_MS`
  12 s in tests/template-harness.ts, still about 2x under the stop, and the clean checks call `checkBotClean`, which
  tries once more when the only problem is that deadline. Every other problem still fails the assertion. Under 8 busy
  loops: templates.test.ts 13/13, templates-trivia 11/11, templates-character 20/20, and 13/13 again for the first
  under that load.
- tests/templates-character-final.test.ts, "S1: a raid of 30 accounts with crisis words behind a running turn" (same
  PR run, `due in about 30 seconds, not now: 24267 ms`): the channel's combined line is due 30 s after its first crisis
  message, and the test measured that from `Date.now()` after the 30-message loop, so the loop's own duration (5.7 s
  on the stalled runner) came off the window. The window is measured from before the loop now, with the loop's
  duration added to its upper bound for a timer set partway through it. 3 of 3 pass under 8 busy loops.
- Already fixed when CI was last tuned: storage-workers (a8cd911), discord-apps 401 marking (9fd0c27), app-agents web
  search (4433295), the e2e popup authorize (e2e/mock-discord.ts) and builds typechecks (419b868). Each passed 20
  runs under 8 busy loops.

## Former Azure self-hosted CI

CI no longer reads `CI_RUNNER_LABELS`; its test, camelrun, web and e2e jobs use Blacksmith except on draft and fork PRs.
The native ARM64 image build and production deploy retain their existing GitHub-hosted runners.
The former Azure pool is documented below for administration. **It no longer exists:** the machine went on 2026-11-04/05
([Devbox tests](#devbox-tests-retired)), its four runners were deregistered from org `qaml-ai`, and coming back would mean a new
Azure VM, a Tailscale node, Docker on it ("Docker on a sprite" above shows why that is not free) and a workflow change.

The Azure setup used `CI_RUNNER_LABELS=["self-hosted","Linux","X64","azure-ci"]` with four organization-scoped
runners on `camel-devbox`: `camel-devbox-ci-1` through `camel-devbox-ci-4`. Their accounts were `camel-ci-1` through
`camel-ci-4`, with installations in `/home/camel-ci-{1,2,3,4}/actions-runner`. Each runs as an enabled systemd service
(`actions.runner.qaml-ai.camel-devbox-ci-{1,2,3,4}.service`). All share `camel-bots-ci.slice`, limited to
8 vCPUs and 24 GiB; each service is limited to 2 vCPUs and 6 GiB. Its parent `camel.slice` has CPUWeight=300
versus system.slice's 100 (DST runs under cron there). CPUs are shared, with CI favored under contention;
when CI is idle, DST can use all CPUs. No CPU affinity is imposed. Docker service
containers run under the existing Docker daemon and are outside those service limits. CI jobs time out after
20 minutes. The VM also hosts other workloads.

The dedicated CI accounts have separate work directories and Docker access. Required packages are Git, build-essential,
pkg-config, libsqlite3-dev, rustup, and the Chromium and WebKit system dependencies for the locked Playwright
version. `actions/setup-node` installs Node 22; Cargo selects the repository's pinned Rust toolchain.

If multiple runner services share the VM, give each service a distinct `E2E_PORT` in its runner `.env` file
(15179 through 15182 for the four installed runners) and restart the services after changing it. Both Playwright configs honor that
variable; each runner executes only one job at a time. Postgres uses a dynamically assigned Docker host port,
so concurrent test jobs get separate databases without competing for port 5432. Browser downloads and Cargo
caches must also live in separate runner account homes. System dependencies are provisioned on the VM rather
than installed with sudo during CI jobs.

Inspect runner services with `sudo systemctl status 'actions.runner.qaml-ai.camel-devbox-ci-*'` and their logs with
`sudo journalctl -u actions.runner.qaml-ai.camel-devbox-ci-1.service`. The current `gh workflow run CI` uses Blacksmith and does not trigger a production deployment.
Deleting the variable does not change current CI routing. The runner services need outbound GitHub
access; Tailscale is used for VM administration.

The `azure-ci` organization runner group allows only `qaml-ai/camel-bots`, `qaml-ai/run`, and `qaml-ai/camelAI`.
It also restricts use to explicitly listed CI workflow files on trusted branches (main, plus camelAI's production
CI). Pull-request merge refs are excluded. `run` and `camelAI` are public, so this workflow restriction is enforced
by GitHub at the runner-group level, not only by an editable `runs-on` expression. All repositories share the four
runner slots and the same resource budget. `camel-bots-ci` remains as a compatibility label.

An allowed workflow can select this pool with:

```yaml
runs-on:
  group: azure-ci
  labels: [self-hosted, Linux, X64, azure-ci]
```

Use GitHub-hosted runners for PRs and other refs. Add a workflow to the group's explicit trusted-ref allowlist before
routing it here. Additional repository access is managed in the organization's Actions runner-group settings.
