---
name: camel-bots-sprites
description: Run camel-bots tests, typecheck, builds and any other heavy work on the team's Fly.io Sprites pool instead of the laptop; fan out one job per sprite. For people logged in to the camelai Sprites org (sprite login -o camelai). Use for the full suite, for parallel jobs, and whenever a local run would want Postgres, Rust or several cores.
---

# camel-bots on Sprites

Needs the `sprite` CLI logged in to the `camelai` org (`sprite login -o camelai`). The pool is
`bots-pool-1..SPRITE_POOL` (default 32) in that org, plus the coordinator `rt-coordinator` (shared with camelRun's pool;
leases are kept by sprite name). A sleeping sprite costs nothing, so a warm pool is free to keep.

The laptop is for reading, editing and a fast loop you are driving. Everything heavier goes to the sprites, in parallel
when the work splits; the devbox keeps the full CI-equivalent pass ([AGENTS.md](../../../AGENTS.md#build-and-test)).

## What a run prepares

Each run takes the committed tree at the ref (`git archive`, never the working directory, so `.env.local` and ignored
files stay on the laptop), rsyncs it to the sprite's `~/bots`, and before your command:

- resets Postgres (no databases left from earlier runs; `fsync` off, 1000 connections, as CI) and exports
  `TEST_DATABASE_URL`, so the database tests run instead of skipping;
- puts Node 22 first on the path (under Node 23 and later `node:sqlite` breaks a test);
- runs `npm ci` when `package-lock.json` changed, and rebuilds v8-exec (and the SQLite guard) when their sources changed.

The job runs detached into `~/runs/<id>.log`; the script follows it with long polls, so a dropped poll is not a lost
run. A sprite that restarts under a job takes the job with it: the run is claimed again and started once more.

## Commands

```sh
scripts/sprite-test                                     # npm test at HEAD: 6 shards on 6 sprites, about 3.5 minutes
scripts/sprite-test origin/fix/x                        # npm test at a ref
scripts/sprite-test HEAD npm test                       # any command, in the checkout at that commit
scripts/sprite-test HEAD npm run typecheck              # typecheck, build, build:native, build:v8-exec, bench:*
scripts/sprite-test HEAD npm run build
scripts/sprite-test HEAD node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/api.test.ts
scripts/sprite-test HEAD bash -lc 'npm run -s typecheck && npm run -s build'   # a stage of several commands
scripts/sprite-test --dirty HEAD npm run build           # tracked changes you have not committed
scripts/sprite-test --status                            # the leases, and the commit and lock of every sprite
scripts/sprite-test --warm                              # prepare every free sprite at HEAD (or at a ref)
```

`SPRITE_SHARDS` sets the shards of `npm test` (default 6; a sprite has 8 vCPUs and 8 GB). `SPRITE_NAME="bots-pool-1 …"`
pins the sprites a run may use. Everything else is in the header of `scripts/sprite-test`.

Send there by default: the full suite, chosen files, `npm run typecheck`, `npm run build`, `npm ci`, `build:native`,
`build:v8-exec`, benchmarks, and any check that wants Postgres — anything over about 30 seconds or that wants several
cores. Keep on the laptop: reading, searching, editing, and the rerun loop you are driving.

## Fan out

Every invocation leases its own sprite(s) through the coordinator, so parallel work is several invocations: start them
in the background and wait; each prints its own log as it comes.

```sh
scripts/sprite-test HEAD npm run typecheck &
scripts/sprite-test HEAD npm run build &
scripts/sprite-test HEAD node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/api.test.ts &
wait
```

What not to do: don't split a single test file across sprites (a full `npm test` is already sharded by file), don't fan
the same job out ten ways, and don't leave a job running to "have a machine ready". A single file is seconds once the
sprite has the commit; a full suite is about 3.5 minutes.

The pool grows when the work does: it is `bots-pool-1..SPRITE_POOL` (default 32), a sleeping sprite costs nothing, and a
run creates the next pool sprite itself when every existing one is busy. So raise it rather than queue, and add one ahead
of time when you know the work is coming:

```sh
sprite create -o camelai --skip-console bots-pool-33
SPRITE_POOL=33 scripts/sprite-test --warm     # prepares every free sprite at HEAD, the new one included
```

A new sprite sets itself up on its first run — Node 22, packages, Postgres, node_modules and the v8-exec build, a few
minutes once. `--warm` prepares the sprites that exist; it does not create them. Don't serialise jobs to keep the pool
small.

Checks that need Docker or the devbox's services stay on the devbox (or CI): sprites have neither.

## Leases, waiting and exit codes

A run leases its sprites at once through `rt-coordinator` (one lease file under `flock`, renewed every minute), and each
sprite keeps a `~/lease` lock directory that backs it: two runs never share a machine. A lease that stops being renewed
is stale after `SPRITE_LEASE_STALE` (300 s) and may be taken over; a run that finds every sprite busy waits up to
`SPRITE_WAIT_MINUTES` (30).

- exit 0: the command's status (the worst shard's, for `npm test`);
- 75: not enough free sprites within `SPRITE_WAIT_MINUTES` — raise `SPRITE_POOL` or retry later, never kill someone
  else's run;
- 69: contact was lost; the job carries on, its log and status are `~/runs/<id>.log` and `.exit` on that sprite;
- 137: the job was killed, or died without an exit status;
- 130: stopped with Ctrl-C (the jobs are stopped and released too).

Rules: commit before a run that matters (`--dirty` is for work in progress, and only tracked files travel); don't edit
`~/bots` on a sprite, don't kill another run's job, and don't hold a lease for interactive work — claim, run, release.
`SPRITE_RUN_HOURS` (default 2) is a run's time limit.

## When a shard fails

A shard's failures in at most 3 files are rerun alone; a file that passes then is reported as flaky, and a flaky test is
fixed, not rerun until green ([docs/ci.md](../../../docs/ci.md#when-main-is-red)).
