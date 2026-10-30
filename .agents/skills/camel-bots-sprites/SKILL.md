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
reinstalls dependencies or rebuilds v8-exec only when they changed, runs the command and releases the lease. Exit status
75 means every sprite is busy. Logs stay in `~/runs/` on the sprite.

`SPRITE_POOL` changes the pool size, `SPRITE_LEASE_HOURS` the takeover age (default 3), and `SPRITE_NAME` pins one
sprite. Don't exec on a pool sprite outside a lease: another agent may be mid-run, and each run replaces `~/bots`.

Sprites have no Docker, so anything that needs it stays on the devbox or CI. Web checks need their own install:
`scripts/sprite-test HEAD sh -c 'cd web && npm ci && npm test'`.
