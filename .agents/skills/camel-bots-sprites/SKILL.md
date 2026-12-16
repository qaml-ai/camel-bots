---
name: camel-bots-sprites
description: Run camel-bots tests, typecheck, builds and other heavy work on the camelai Fly Sprites 2 pool with flyctl. Fan out one job per sprite.
---

# camel-bots on Sprites

`scripts/sprite-test [ref] [command...]` sends the committed tree at a ref to a leased sprite and runs a command there.
The laptop keeps reading, editing and the loop you are driving; suites, typecheck, builds and anything over about 30
seconds go here. Docker runs on a sprite, so container-dependent checks run here too.

Use flyctl v0.5.34 or later. The script looks for `FLY_BIN` (path to the executable), then `fly` or `flyctl` on
`PATH`, then `~/.fly/bin/fly`. Use `fly auth login` or let flyctl use `SPRITE_TOKEN` or `FLY_API_TOKEN`.
For a new SSH key, run `ssh camelai@sprites.dev` once and follow the browser approval prompt.

The org switch only changes new sprites. During migration pin `SPRITE_NAME` to fresh Sprites 2 workers until
the pool has been rebuilt. Keep using the shared `rt-coordinator` for leases. See [docs/ci.md](../../../docs/ci.md#docker-on-a-sprite).

```sh
scripts/sprite-test                                     # CI's pass at HEAD: unit suite sharded 6 ways, plus root typecheck, reuse tests and web checks on shard 1
scripts/sprite-test origin/fix/x                        # the same pass at a ref
scripts/sprite-test --targeted tests/api.test.ts         # chosen test files
scripts/sprite-test HEAD npm run typecheck               # any command, in the checkout at that commit
scripts/sprite-test HEAD npm run build:workerd           # build:workerd, build:web, typecheck:workerd
scripts/sprite-test HEAD node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/api.test.ts
scripts/sprite-test HEAD bash -lc 'npm run -s typecheck && npm run -s build'   # a stage of several commands
scripts/sprite-test --dirty HEAD npm run build           # the working tree, uncommitted (untracked included)
scripts/sprite-test --status                             # who holds which sprite, and the commit each has
scripts/sprite-test --stats                              # leases, their ages, the commits the pool holds
scripts/sprite-test --grow 4                             # create and warm four more pool sprites
scripts/sprite-test --reap 30                            # sprites nothing has used in 30 days; deletes nothing
scripts/sprite-test --warm                               # prepare every free sprite at HEAD
```

A run gets the tree from `git archive` (never the working directory: `.env.local` and ignored files stay on the laptop),
then Node 24 on the path, a fresh Postgres container with
CI's flags and `TEST_DATABASE_URL` exported (so the database tests run), and `npm ci` when `package-lock.json` or Node
changed. `--dirty` sends the working tree as a
temporary commit: staged, unstaged and untracked files (`.gitignore` still applies), without touching your index, and
never secrets (`.env*`, `.dev.vars*`, keys, `*.tfvars`, credentials files: it lists what it kept back). `SPRITE_SHARDS`
sets the shards (default 6), `SPRITE_NAME` pins sprites, `SPRITE_POOL` the pool size (default 33);
`scripts/sprite-test --help` lists the rest.

`scripts/sprite-test` is only this repo's configuration: the machinery is `scripts/sprite-test-core.sh`, a copy of the
core agent-runtime keeps at the same path. Change the machinery in both repos, keeping the copies the same;
if this repo starts relying on a new core feature, name it in `sprite_requires`, so a core without it stops with
a clear error (`scripts/sprite-test --check-core`, and `tests/sprite-test.test.ts`).

Fan out by starting several and waiting — each leases its own sprite:

```sh
scripts/sprite-test HEAD npm run typecheck &
scripts/sprite-test HEAD npm run build &
scripts/sprite-test HEAD node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/api.test.ts &
wait
```

The script creates the next missing `bots-pool-N` when every existing one is busy. Sleeping sprites still incur storage
charges. To add one ahead of time, use an unused name with `fly sprites create -o camelai --skip-console bots-pool-33` then
`SPRITE_NAME=bots-pool-33 scripts/sprite-test --warm` (a new sprite sets itself up once: Node, packages, Postgres).

**Never mount a sprite's filesystem.** Measured on the pools: sshfs costs one round trip per file (22.9 ms for a 1 KB
read), so `grep -r` over 300 files takes 8.2 s against 0.004 s natively; worse, when the tunnel dies a mount returns
**empty listings and `ENOENT` for files that exist**, and a write reports success and vanishes. Copy the tree and run the
work natively. The script uses rsync over `fly sprites proxy -o camelai -s %h --ssh` with a tar stream over
`fly sprites exec --stdin` if rsync fails. `--fetch` brings results back with rsync. For a single file use
`fly sprites file pull` or `fly sprites file push` (push limit 16 MiB). Probe readiness with `fly sprites exec`.

Docker runs under systemd. The script retains the Sprites 1 workarounds pending verification on Sprites 2.
Probe Postgres over TCP, use `--network host` for images starting as non-root and avoid relying on container
resource limits. Detached jobs renew a five-minute `sprite-env keep-awake` hold every minute with their lock.

Leases, waiting, exit codes (75 no sprite free, 69 contact lost, 137 killed) and the sync/retry machinery: the core's
header and `scripts/sprite-test --help`; the cross-repo rules are `~/.agents/skills/sprites/SKILL.md`. A shard's failures in at most 3
files are rerun alone, and a file that passes then is flaky: fix it, don't rerun until green.
