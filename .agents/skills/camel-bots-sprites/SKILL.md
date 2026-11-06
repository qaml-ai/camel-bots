---
name: camel-bots-sprites
description: Run camel-bots tests, typecheck, builds and any other heavy work on the team's Fly.io Sprites pool instead of the laptop; fan out one job per sprite. For people logged in to the camelai Sprites org (sprite login -o camelai).
---

# camel-bots on Sprites

`scripts/sprite-test [ref] [command...]` sends the committed tree at a ref to a leased sprite and runs a command there.
The laptop keeps reading, editing and the loop you are driving; suites, typecheck, builds and anything over about 30
seconds go here. The pool is the only remote door: the devbox was retired on 2026-11-05, and Docker runs on a
sprite, so a container-dependent check is no reason to keep a machine.

```sh
scripts/sprite-test                                     # CI's pass at HEAD: unit suite sharded 6 ways, plus root typecheck, reuse tests and web checks on shard 1
scripts/sprite-test origin/fix/x                        # the same pass at a ref
scripts/sprite-test --targeted tests/api.test.ts         # chosen test files
scripts/sprite-test HEAD npm run typecheck               # any command, in the checkout at that commit
scripts/sprite-test HEAD npm run build                   # build, build:native, build:v8-exec, bench:*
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
then Node 22 first on the path (under Node 23 and later `node:sqlite` breaks a test), a fresh Postgres container with
CI's flags and `TEST_DATABASE_URL` exported (so the database tests run), `npm ci` when `package-lock.json` or Node
changed, and a v8-exec and SQLite-guard rebuild when their sources changed. `--dirty` sends the working tree as a
temporary commit: staged, unstaged and untracked files (`.gitignore` still applies), without touching your index, and
never secrets (`.env*`, `.dev.vars*`, keys, `*.tfvars`, credentials files: it lists what it kept back). `SPRITE_SHARDS`
sets the shards (default 6), `SPRITE_NAME` pins sprites, `SPRITE_POOL` the pool size (default 33);
`scripts/sprite-test --help` lists the rest.

`scripts/sprite-test` is only this repo's configuration: the machinery is the shared core in the sprites skill
(`~/.agents/skills/sprites/scripts/sprite-test-core.sh`), which agent-runtime runs too. Change the machinery there, for
both repos; if this repo starts relying on a new core feature, name it in `sprite_requires`, so an older core stops with
a clear error (`scripts/sprite-test --check-core`, and `tests/sprite-test.test.ts` where a core is installed).

Fan out by starting several and waiting — each leases its own sprite:

```sh
scripts/sprite-test HEAD npm run typecheck &
scripts/sprite-test HEAD npm run build &
scripts/sprite-test HEAD node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/api.test.ts &
wait
```

The pool grows when the work does: a sleeping sprite costs nothing, and a run creates the next `bots-pool-N` itself when
every existing one is busy. To add one ahead of time, `sprite create -o camelai --skip-console bots-pool-33` then
`SPRITE_NAME=bots-pool-33 scripts/sprite-test --warm` (a new sprite sets itself up once: Node 22, packages, Postgres,
v8-exec).

**Never mount a sprite's filesystem.** Measured on the pools: sshfs costs one round trip per file (22.9 ms for a 1 KB
read), so `grep -r` over 300 files takes 8.2 s against 0.004 s natively; worse, when the tunnel dies a mount returns
**empty listings and `ENOENT` for files that exist**, and a write reports success and vanishes. Copy the tree and run the
work natively, which is what this script does: rsync over `sprite proxy --ssh` (no sshd, no keys, no macFUSE), a tar
stream if rsync fails. `--fetch` brings results back the same way, about 8 MB/s; `sprite file push`/`pull` is for one hot
file only, at about 60 ms a file, and needs rsync 3.x. `sprite info`'s `Status` is noisy; a real `exec` is the probe.

Docker runs on a sprite (bridge networking, `-p`, `docker build` included), with three limits: no `docker exec` into a
container whose process is not root (probe over TCP), no bridge container whose image starts as non-root (use
`--network host`), and no resource limits. A Postgres container on a tmpfs data directory halved a full run: 10 minutes
and no failures, against 18 minutes and 9 load flakes before it. [docs/ci.md](../../../docs/ci.md) has the setup and
the numbers.

Leases, waiting, exit codes (75 no sprite free, 69 contact lost, 137 killed) and the sync/retry machinery: the core's
header and `scripts/sprite-test --help`; the cross-repo rules are `~/.agents/skills/sprites/SKILL.md`. A shard's failures in at most 3
files are rerun alone, and a file that passes then is flaky: fix it, don't rerun until green.
