---
name: camel-bots-sprites
description: Run camel-bots tests, typechecks, builds and other heavy work on Fly Sprites 2 with flyctl. Each shard forks the bots-golden checkpoint.
---

# camel-bots on Sprites

`scripts/sprite-test [ref] [command...]` runs a command on a new fork of `bots-golden` in the `camelai` organization.
Keep reading and editing local. Send suites, typechecks, builds, Docker work and anything over about 30 seconds here.

Use Python 3.8+ and flyctl v0.5.34 or later. The script looks for `FLY_BIN` (path to the executable), then `fly` or `flyctl` on
`PATH`, then `~/.fly/bin/fly`. Use `fly auth login` or let flyctl use `SPRITE_TOKEN` or `FLY_API_TOKEN`.
For a new SSH key, run `ssh camelai@sprites.dev` once and follow the browser approval prompt.

Check `scripts/sprite-test --status` for the golden checkpoint and locally tracked forks. Before the first run,
an operator must provision the shared sprite with `scripts/sprite-test --warm origin/main`. Use
`scripts/sprite-test --refresh origin/main` to update it. Both take a trusted committed ref and default to HEAD.
Every fork inherits those files. Keep uncommitted work, unreviewed code and secrets off the golden sprite.
Ordinary jobs never refresh it. See [docs/ci.md](../../../docs/ci.md#forks-on-sprites-2).

```sh
scripts/sprite-test                                     # CI's pass at HEAD: unit suite sharded 6 ways, plus root typecheck, reuse tests and web checks on shard 1
scripts/sprite-test origin/fix/x                        # the same pass at a ref
scripts/sprite-test --targeted tests/api.test.ts         # chosen test files
scripts/sprite-test HEAD npm run typecheck               # any command, in the checkout at that commit
scripts/sprite-test HEAD npm run build:workerd           # build:workerd, build:web, typecheck:workerd
scripts/sprite-test HEAD node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/api.test.ts
scripts/sprite-test HEAD bash -lc 'npm run -s typecheck && npm run -s build'   # a stage of several commands
scripts/sprite-test --dirty HEAD npm run build           # the working tree, uncommitted (untracked included)
scripts/sprite-test --keep HEAD npm run typecheck        # keep this fork for inspection
scripts/sprite-test --fetch NAME runs/ID.log ./run.log   # use the retained fork's exact name and run ID
scripts/sprite-test --stats                              # golden checkpoint and local fork summary
```

Each invocation pins the checkpoint in `~/.sprite-test-published` on `bots-golden` and checks the ID against Fly's
list. A missing marker requires a trusted refresh. Each fork verifies the checkpoint ID, commit and nonce
before sync. Each shard runs on its own durable `bots-job-…` fork with
Node 24, a fresh Postgres container and `TEST_DATABASE_URL`. The script runs `npm ci` when a lockfile or Node
changes. `SPRITE_SHARDS` sets the full pass's shard count (default 6). Remove obsolete pool settings.
`--grow` and `SPRITE_NAME` are rejected.

By default `git archive` sends only the committed tree. `--dirty` includes staged, unstaged and untracked files
in a temporary commit without touching your index. Ignored files stay local. The script lists excluded changes
to secret files such as `.env*`, `.dev.vars*`, keys, `*.tfvars` and credentials files.

Independent commands can run in parallel.

```sh
scripts/sprite-test HEAD npm run typecheck &
scripts/sprite-test HEAD npm run build &
scripts/sprite-test HEAD node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/api.test.ts &
wait
```

Runs sharing local state coordinate their requests per org. Each fork counts toward both default limits of 10 creates and
30 checkpoint, restore or fork operations per minute. The script queues requests and handles 429 responses
with `Retry-After` and exponential backoff. Exit 75 means `SPRITE_WAIT_MINUTES` expired (default 30).
Exit 69 means contact was lost.
A restart retries the job on its original fork. Exit 137 indicates a killed job or exhausted restart retries.

The script destroys forks on success, failure, interruption and lost contact. Use `--artifacts=DIR --output=LOCAL`
to collect files in `LOCAL/shard-N` before cleanup. With `--keep`, fetch what you need, then verify and remove
only your retained fork with `fly sprites destroy -o camelai NAME` using its exact name.

**`scripts/sprite-test --reap [days]` deletes confirmed local orphans** left by exited clients, including killed
clients. The default is zero days. It skips active clients, kept forks and names with changed identities.

**Never mount a sprite's filesystem.** Measured on the pools: sshfs costs one round trip per file (22.9 ms for a 1 KB
read), so `grep -r` over 300 files takes 8.2 s against 0.004 s natively; worse, when the tunnel dies a mount returns
**empty listings and `ENOENT` for files that exist**, and a write reports success and vanishes. Copy the tree and run the
work natively. The script uses rsync over `fly sprites proxy -o camelai -s %h --ssh` with a tar stream over
`fly sprites exec --stdin` if rsync fails. `--fetch` brings results back with rsync. For a single file use
`fly sprites file pull` or `fly sprites file push` (push limit 16 MiB). Probe readiness with `fly sprites exec`.

Docker runs under systemd. The script retains the Sprites 1 workarounds pending verification on Sprites 2.
Probe Postgres over TCP, use `--network host` for images starting as non-root and avoid relying on container
resource limits. Detached jobs renew a five-minute `sprite-env keep-awake` hold every minute.

See `scripts/sprite-test --help` for all options. The repo configuration lives in `scripts/sprite-test` and
the implementation in `scripts/sprite-test-core.sh` and `scripts/sprite-forks.py`. List required core features in `sprite_requires`.
`scripts/sprite-test --check-core` and `tests/sprite-test.test.ts` check that contract.
If a test fails and passes on the same commit, fix the flaky test before moving on.
