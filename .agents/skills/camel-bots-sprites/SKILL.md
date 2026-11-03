---
name: camel-bots-sprites
description: Run camel-bots tests on the team's Fly.io Sprites pool instead of the laptop. For people logged in to the camelai Sprites org. Use when running test files or the full suite off the machine.
---

# camel-bots on Sprites

Needs the `sprite` CLI logged in to the `camelai` org (`sprite login -o camelai`). With your work committed:

```sh
scripts/sprite-test                   # npm test at HEAD as 6 shards on 6 sprites; run it in the background
scripts/sprite-test origin/fix/x      # npm test at a ref
scripts/sprite-test HEAD node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<file>.test.ts
scripts/sprite-test --warm            # sync every free sprite to HEAD, so the next runs start at once
scripts/sprite-test --status          # who holds which sprite, and the commit each one has
```

`scripts/devbox-test` remains the way to run the full suite before review ([AGENTS.md](../../../AGENTS.md#build-and-test)).

The pool is `bots-pool-1..8`. Each sprite keeps Node 22, Postgres (1000 connections, durability off, as CI), node_modules
and the v8-exec build between runs; a sleeping sprite costs nothing. A run leases its sprites through the
`rt-coordinator` sprite (shared with camelRun's pool), sends only the committed tree at the ref (never `.env.local` or
ignored files) with rsync (a check of half a second when the sprite already has it), and runs the command detached with
`TEST_DATABASE_URL` set, so the Postgres tests run. A full suite takes about 3.5 minutes and runs as many tests as CI.
How it works, the settings and the exit codes: the header of `scripts/sprite-test`.

Sprites restarts a sprite now and then; a shard whose job died that way runs again once on the same sprite, so that run
takes longer. Every busy sprite makes a run wait (up to 30 minutes, `SPRITE_WAIT_MINUTES`); exit 75 if none frees.
