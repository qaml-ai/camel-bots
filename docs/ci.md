# CI and deploys

Every push to main runs CI (.github/workflows/ci.yml). When CI passes, Deploy (.github/workflows/deploy.yml) rolls
the commit out to ECS. Nothing else gates a deploy: no PRs, no branch protection, no merge queue.

## The pipeline

CI's jobs all start together:

| job | what | about |
|---|---|---|
| v8-exec | the bot sandbox's binary (sandbox/v8-exec), from the actions cache when its sources are unchanged | 10 s |
| test (1), test (2) | the root typecheck, then half of tests/*.test.ts each (`TEST_SHARD`, package.json), each with its own Postgres; waits for v8-exec | 1.5-2 min |
| web | web/: openapi.gen.ts up to date, typecheck, unit tests, the build | 45 s |
| e2e (1-4) | web/'s Playwright tests, a quarter each, against a mock-mode build served by `vite preview` | 1-1.5 min |
| image | main only: builds the production image natively on an ARM64 runner and pushes it to ECR as `<sha:12>` | 1.3 min warm, 4 min cold |

The image job can't fail CI (`continue-on-error`). If it fails, Deploy builds the image itself, under QEMU, which
takes about 2 minutes longer.

Deploy runs on `workflow_run` once CI has passed on main. It skips a commit when production already runs a newer one.
It builds the image only when ECR doesn't have it yet, and then runs infra/ecs-deploy.sh. That script registers a task
definition revision for each service, rolls both services (new task first; the circuit breaker rolls back a failed
rollout) and waits for the new tasks to be healthy in the target group. The rollout takes about a minute: the task
start, then two health checks 10 s apart. infra/terraform/ecs.tf and alb.tf hold those settings.

## Timings

From a push to the deploy finishing, as medians of recent main runs:

| | CI | Deploy | push to deployed |
|---|---|---|---|
| before (2026-10-09, 15 runs) | 8.1 min: web's Playwright step alone took 6.6 min, all 117 tests on one worker against the dev server | 3.2 min: the image build under QEMU 1.2-1.8 min, the rollout 68 s | 11.3 min (max 13.5) |
| after (2026-10-09, 7 runs) | 2.0 min: the test shards are the longest jobs; the image job takes 1.3 min warm and 4 min cold | 1.6-2.3 min: no build (the image is in ECR); the rollout is most of it, plus any wait behind the previous deploy | 4.4 min (3.7-5.2) |

## When main is red

1. Find the failing job and test: `gh run list --workflow CI --branch main -L 5`, then
   `gh run view <id> --log-failed | grep -E "not ok|✘|Error|##\[error\]"`. In node's TAP output, `not ok N - <name>`
   is followed by `location:` and `error:`. For a Playwright test, the traces are in the run's
   `playwright-traces-<shard>` artifact (`npx playwright show-trace`).
2. Decide whether the test is broken or flaky. Was the commit before green, and does the failure follow the change?
   Rerun once: `gh run rerun <id> --failed`. A test that fails, then passes on the same commit, is flaky. Fix it
   before moving on. Don't just rerun until it passes.
3. Reproduce a flake under load. The runners have 2 vCPUs, and each runs four test files at once, so timing-based
   tests break there first:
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
   - a gateway session or connection kept from the start: on a busy runner the client resumes on a new connection, or
     identifies again on a new session. Send to where it is now (`FakeGateway.broadcast`);
   - an e2e step racing the mock's pretend latency. Hold the mock call with `window.api`
     (e2e/mock-discord.ts, `MockWindow`) until the test is ready.
5. If the image job failed but CI is green, Deploy still ships: it builds the image itself. Look at the image job's
   log when you have time.
6. Deploy failed: `gh run view <id> --log-failed`. If the rollout rolled back (circuit breaker), the new task didn't
   become healthy. Its logs are in CloudWatch (infra/terraform/README.md). Redeploy any commit with
   `gh workflow run Deploy` from that commit, or locally with `infra/ecs-deploy.sh <tag>`.

## Flaky tests fixed

- tests/discord-gateway.test.ts, "identify spacing": it timed READY coming back rather than the identify going out. A
  slow first READY put the two READYs 129 ms apart against a 200 ms interval. Now it times when the queue releases
  each identify.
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
- Each of these three failed with its CI error once its cause was forced (the node's first READY dropped, 74e67ec
  reverted, the turn's delivered mark held for 300 ms) and passed with its fix. Each file passed 20 runs under 8 busy
  loops.
- Already fixed when CI was last tuned: storage-workers (a8cd911), discord-apps 401 marking (9fd0c27), app-agents web
  search (4433295), the e2e popup authorize (e2e/mock-discord.ts) and builds typechecks (419b868). Each passed 20
  runs under 8 busy loops.
