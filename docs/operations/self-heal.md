# Self-healing bots

For operators. Code: src/ops/heal.ts, src/ops/heal-report.ts (phase 0); src/ops/healer.ts, heal-replay.ts, heal-verdict.ts,
the heal worker in src/api/bot-workers.ts and the `failures` tool in src/api/builder.ts (phase 1). Tables: migrations/079_self_heal_capture.sql, 109_heal_attempts.sql.

The plan: when a live bot's handler keeps failing in a way a change to its code could fix, camelBots fixes it on its
own, verifies the fix by replaying the failed events (and a sample of ones that worked), releases it, and leaves its
owner a quiet line in camel-builder's chat with Undo. No click, no email. It ships in phases:

| Phase | What |
|---|---|
| 0 | Capture failed events' payloads and a sample of successful ones; classify failures; `scripts/ops.ts heal --dry` lists candidates; tell owners about Missing Permissions (owner-notices.md). Nothing is ever attempted. |
| 1 (shadow mode: this) | Validation errors, AI timeouts and missing SQL schema: the bot's worker fixes a scratch copy of the released version; `check` and a replay of failed events and sampled successes; every attempt recorded. `HEAL_MODE=shadow`: nothing is released. |
| 1b | Auto-release of a verified fix, auto-rollback, the chat line with Undo. After shadow mode's results. |
| 2 | A preview mode that places events in the bot's real channels, so placement errors reproduce. |

## Payloads (`bot_event_payloads`)

Before this, a failed event kept its error and logs but not what it was for (a command's options, the message, a
button's values), so a fix couldn't be checked against it. Now `Dispatcher.record` writes, in the same statement as the
event's `bot_events` row:

- **every failed event's payload**, and
- **the first 2 successful events a UTC day per bot, kind and name** (a command's name, a component's customId, a
  schedule's name): the sample a fix is checked against for regressions.

The payload is the event as its handler got it (`capturePayload`): the interaction's token, the inbox delivery and an
alarm's claim are left out; an attachment is kept as its id, name, type, size and a voice message's length, never its
URL (signed on Discord's CDN) or bytes; every string is scrubbed of tokens, emails and keys (`redactSecrets`, the same
as the team's tools) and cut at 2,000 characters; past 32 KB as JSON only its kind, bot and time are kept.

They are kept **3 days** (the watcher's hourly prune), a successful message's or edit's (someone's text that nothing
failed on) **24 hours**, and deleted with their bot (docs/operations/data-handling.md). **Team only**: no owner's API reads
them, and the team's dashboard and ops MCP don't either; `heal --dry` shows only how many there are. Read one by hand
when looking at a candidate:

```sql
select payload from bot_event_payloads where event_id = <bot_events.id>;
```

About 200 failures a day, plus at most 2 per bot, kind and name a day: small.

## Classes (`classifyFailure`)

From an event's `reason` and `error`, a pure function, first match wins:

| Class | Kinds | What it is | Attempted from |
|---|---|---|---|
| `validation` | `ephemeral`, `emoji`, `invalid_message` | The host refused what the code asked for (`ephemeral` outside a reply, a bad emoji in a layout, a message's shape). Replay reproduces it exactly. | phase 1 |
| `ai_timeout` | `ai_wall` | Past the event's 30 s while `ctx.ai` was still running. Replay reproduces it roughly. | phase 1 |
| `placement` | `thread_in_thread`, `fetch_messages`, `not_added` | A channel or thread the host doesn't allow there. Preview accepts any channel, so replay doesn't reproduce it yet. | phase 2 |
| `state` | `sql_schema` | Missing table or column (`no such table: X`, `no such column: X`, `table X has no column named Y`). Create the schema on first use, preserving existing data. Replayed against a copy of the live database. | phase 1 |
| `state` | `exception`, `sql`, `wall`, `cpu`, `memory`, `ai_output` | Depends on what the event or the bot's data held, or on the AI's output. | later |
| `not_fixable` | `host`, `discord_permissions`, `ai_budget`, `content_filter`, `rate_limited`, `discord_timeout`, `not_in_server`, `discord_4xx`, `discord_5xx`, `ai_failed`, `not_saved`, `unknown` | Ours, Discord's, or a setting. Never attempted. Missing Permissions gets an owner notice instead. | never |

tests/heal.test.ts holds the production texts each must classify.

## `scripts/ops.ts heal --dry`

```sh
scripts/ops.ts heal --dry [--since 3d] [--json]
```

Failed events since then, by bot, version and `class:kind`, eligible ones first: how many, how many have a payload,
how long since the owner last touched the bot (a save, a preview, a publish, its worker, a camel-builder message), and
whether an attempt would be made. Ineligible, with every reason:

- the class isn't attempted (`not fixable by code`; `placement: not attempted yet`; `state: …`);
- the bot was deleted, is paused, isn't released, or failed on a version that is no longer live;
- a team bot (OPS_MCP_USERS, or an operator-made `pw_` account);
- an abuse reason in `bot_insights.risk_reasons`: `mass_damage`, `fake_accounts`, `steals_logins`, `spam`, `harassment`
  or `scam`. The dashboard's `risk = review` flag alone, adult content, reviewer instructions and profiler refusals
  do not exclude a bot;
- a moderation breaker tripped in the last 7 days;
- its owner had a camel-builder turn refused by the provider (in the 14 days `ops_events` keeps);
- fewer than 2 failures of that kind;
- the owner touched the bot in the last 30 minutes.

It reads only. Nothing is attempted in phase 0, and `heal` without `--dry` refuses.

## Phase 1: attempts in shadow mode (`HEAL_MODE`)

`HEAL_MODE` (src/app/main.ts): `off`, the default, attempts nothing; `shadow` attempts, verifies and records, and
**never releases, saves or touches the owner's draft**. Any other value stops the node (`on` comes with phase 1b). It
runs only on a node with the web API.

### When an attempt is made (src/ops/healer.ts `Healer.round`)

On each watcher round (every 5 minutes), on the node holding the watcher's lease, in the background, one at a time:

- the candidates of the last 24 hours that `heal --dry` calls eligible (the rules above: `validation:*` and
  `ai_timeout` and `state:sql_schema`, 2+ failures, the owner idle 30 minutes, no moderation breaker in 7 days, failing on the live
  version, not a team bot, no abuse reason, no builder refusals);
- **once per failure signature, ever** (the bot, its `class:kind`, its error's first line with numbers folded; a unique
  index holds it across nodes), **one attempt per bot in 24 hours**, one per round;
- **$0.50 an attempt** (the worker's run, camelRun's spend limit on it, and the replays' `ctx.ai`) and **$20 a UTC day**:
  an attempt starts only while a whole attempt's cap still fits under the day's. camelRun holds the day too: the heal
  workers spend from their own end-user credit (subject `camel-heal`, bucket `heal`, allowance $20 a day), never an
  owner's.

The limits are `HEAL_LIMITS` in src/ops/heal-verdict.ts.

### An attempt

1. **A scratch copy.** The live version's sources go into a camelRun project of its own (`Drafts.scratch`), mounted at
   /bot of the bot's **heal worker** (`bot-heal-<bot>`, `BotWorkers.ensureHeal`): the bot's worker as camel-builder hands
   it tasks (the same definition, instructions and tools), but the team's agent, with only the tools that read and check
   (`HEAL_TOOLS`: `failures`, `logs`, `check`, `versions`, `read_version_file`, the SDK reference and guides; no `save`, no
   `preview`). Its tools answer it only while its attempt runs, and its `check` reads the scratch copy. The owner's draft
   and their own worker are never touched.
2. **A short prompt** (`healPrompt`): which bot, that /bot is a scratch copy of v*N*, what failed (one line), "read them
   with `failures`; fix the code so those events work, change nothing else; run `check`; you can't save". camelRun runs
   it with no history and the attempt's spend limit; the server waits for it (15 minutes at most).
3. **What it left.** The scratch copy is read back: the diff against the live version's code (notes left out); `check`
   (bundle and typecheck); and, when it checks, a light **replay** (src/ops/heal-replay.ts) of up to 5 captured failed
   events (3 for an AI timeout) and up to 10 most recent captured successful events for that bot on the live version
   and on the fix: Discord is the preview's recording host (messages checked as live checks them, never sent), the
   data a copy of the bot's database (`Dispatcher.exportDatabase`) on a SQLite worker thread with each event rolled
   back (including schema changes), `ctx.ai` real but paid by the attempt, `ctx.fetch` GET and HEAD through the
   outbound policy and any other method an empty 200, schedules, agents, voice and images doing nothing.
   Missing-schema attempts require that database copy: export failure ends the attempt as `error`, so an empty
   fallback cannot manufacture a missing-table failure. The worker repairs initialization in code
   (`create table if not exists`, or checking for and adding a column). See [storage.md](../storage.md) and
   [bot-authoring.md](../bot-authoring.md#rules-for-your-sql).
4. **The verdict** (`healVerdict`): `verified` when `check` passed, the failure reproduced on the live version, and
   every reproduced event passes on the fix, and no sampled event that passes on live fails (or is missing) on the
   fix; `not_reproduced` when it checks but none reproduced (it can't be told); `fix_failed` when the worker changed
   nothing, the fix fails `check`, the events still fail, or a sampled success regresses (the reason records each
   event ID); `over_budget` at the cap; `error` for ours (camelRun, unrecorded sources). Samples that fail on live do
   not establish a regression. When there are no samples, verification can still pass, with that gap noted in the
   reason and replay notes. The scratch copy is deleted.

Every attempt is a `heal_attempts` row: the prompt, the worker's answer, the diff and its size, whether `check` passed
(and its problems), the replay's per-event results, the cost, and when. Logged as `heal_attempted`, then
`heal_verified` or `heal_failed` (CloudWatch and `ops_events`). Team only; kept 30 days; deleted with the bot (its heal
worker too).

### The `failures` tool

camel-builder, its workers and the heal workers have `failures`: a bot's failed live events of the last 3 days, grouped
by version (and whether it is live), event kind and name, and error (first line, numbers folded), most first, with
counts, first and last seen, and up to 2 example inputs each in a safe shape (`safeInput`): a command's name and options,
a button's or form's customId, values and fields, a schedule's name and data, files as name, type and size. A message
only as its metadata (length, whether it mentioned the bot, came from a bot or replied, its attachments' metadata), never
its text; never who did it. Raw payloads stay team only.

### Reading them

```sh
scripts/ops.ts heal --attempts [--since 7d]   # each attempt: state, cost, check, fix size, why
scripts/ops.ts heal --show <id>               # one: its prompt, the worker's answer, check, replay and diff
```

The watcher's `heal_errors` finding (product_signal) opens when 3+ attempts in 24 hours ended in `error`, over half of
those that ended.

### Turning shadow mode on

A production setting, so the operator's: add `HEAL_MODE = "shadow"` to `var.app_env` in infra/terraform/variables.tf
(production's default) in a PR, merge it, apply it with `infra/apply.sh`, and roll the services (operations README,
"Model settings"). Off again: remove it and apply. Watch `heal --attempts` and the day's spend; phase 1b waits for three
days of results.
