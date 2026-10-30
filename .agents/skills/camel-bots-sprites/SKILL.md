---
name: camel-bots-sprites
description: Run camel-bots tests and builds on the shared pool of prepared Fly.io Sprites instead of the laptop. Use when iterating on camel-bots test files off the machine, or for parallel runs when the devbox is busy or down.
---

# camel-bots sprites

The pool is `bots-pool-1` and `bots-pool-2` in the Fly.io org `camelai`, each with Node 22, Postgres, `node_modules` and the
v8-exec build. Install the `sprite` CLI from sprites.dev and run `sprite login` first. With your work committed:

```sh
scripts/sprite-test                                  # npm test at HEAD; run it in the background
scripts/sprite-test origin/fix/x                     # npm test at a ref
scripts/sprite-test HEAD node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<file>.test.ts
```

`scripts/devbox-test` remains the way to run the full suite before review ([AGENTS.md](../../../AGENTS.md#build-and-test)).

It leases a free sprite, ships the committed tree only (never `.env.local` or ignored files), resets Postgres,
reinstalls dependencies or rebuilds v8-exec only when they changed, runs the command and releases the lease. When every sprite is busy it waits for one, printing who holds them; exit status 75 means none came free in
`SPRITE_WAIT_MINUTES` (default 30). Logs stay in `~/runs/` on the sprite.

The command runs as a service on the sprite and holds a Task, so a dropped connection or a sleeping laptop doesn't end it
or let the sprite pause. The
script polls and streams its output; the job writes `~/runs/<id>.log` and `~/runs/<id>.exit` and releases the lease
itself. Exit status 69 means the script lost contact: the job carries on, so read those two files instead of rerunning.
Postgres runs as CI's does (`fsync=off`, `synchronous_commit=off`, `full_page_writes=off`, 1000 connections).

`SPRITE_ORG` changes the org, `SPRITE_POOL` the pool size, `SPRITE_LEASE_STALE` the seconds without a refresh after which a lease counts as dead and is taken over (default 300; a
live run refreshes every minute),
`SPRITE_RUN_HOURS` the job's time limit (default 2), `SPRITE_POLL_FAILURES` the failed polls before giving up (default
40, about 10 minutes), and `SPRITE_NAME` pins one sprite. Don't exec on a pool sprite outside a lease: another agent may be mid-run, and each run replaces `~/bots`.

Sprites have no Docker, so anything that needs it stays on the devbox or CI. Web checks need their own install:
`scripts/sprite-test HEAD sh -c 'cd web && npm ci && npm test'`.
