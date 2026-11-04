---
name: camel-bots-sprites
description: Run camel-bots tests on the team's Fly.io Sprites pool instead of the laptop. For people logged in to the camelai Sprites org. Use when running test files or the full suite off the machine.
---

# camel-bots on Sprites

Needs the `sprite` CLI logged in to the `camelai` org (`sprite login -o camelai`). With your work committed:

```sh
scripts/sprite-test                   # CI's unit suite, root typecheck and web checks; run in the background
scripts/sprite-test origin/fix/x      # the same checks at a ref
scripts/sprite-test --targeted tests/api.test.ts  # chosen files at HEAD
scripts/sprite-test HEAD npm run typecheck        # any command, in the checkout
scripts/sprite-test --warm            # sync every free sprite to HEAD, so the next runs start at once
scripts/sprite-test --status          # who holds which sprite, and the commit each one has
```

`scripts/sprite-test` is the only way to run full suites and commit tests off the laptop ([AGENTS.md](../../../AGENTS.md#build-and-test)).

The pool is `bots-pool-1..32`. Each sprite keeps Node 22, Postgres (1000 connections, durability off, as CI), node_modules
and the v8-exec build between runs; a sleeping sprite costs nothing. A run leases its sprites through the
`rt-coordinator` sprite (shared with camelRun's pool), sends only the committed tree at the ref (never `.env.local` or
ignored files) with rsync (a check of half a second when the sprite already has it), and runs the command detached with
`TEST_DATABASE_URL` set, so the Postgres tests run. The default run shards the unit suite across six sprites; shard 1 also runs CI's reuse tests, root typecheck and web checks (API type freshness, unit tests and build). The camelRun integration
and Playwright jobs run only in CI.
How it works, the settings and the exit codes: the header of `scripts/sprite-test`.

Sprites restarts a sprite now and then; a shard whose job died that way runs again once on the same sprite, so that run
takes longer. Every busy sprite makes a run wait (up to 30 minutes, `SPRITE_WAIT_MINUTES`); exit 75 if none frees.
