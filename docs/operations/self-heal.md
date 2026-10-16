# Self-healing bots

For operators. Code: src/ops/heal.ts, src/ops/heal-report.ts. Table: migrations/079_self_heal_capture.sql.

The plan: when a live bot's handler keeps failing in a way a change to its code could fix, camelBots fixes it on its
own, verifies the fix by replaying the failed events (and a sample of ones that worked), releases it, and leaves its
owner a quiet line in camel-builder's chat with Undo. No click, no email. It ships in phases:

| Phase | What |
|---|---|
| 0 (this) | Capture failed events' payloads and a sample of successful ones; classify failures; `scripts/ops.ts heal --dry` lists candidates; tell owners about Missing Permissions (owner-notices.md). Nothing is ever attempted. |
| 1 | Validation errors and AI timeouts: the bot's worker fixes a scratch copy of the released version, the release gates (reproduced, fixed, `check`, scoped diff, no new failures on the sample), auto-release, auto-rollback, the chat line with Undo. Three days in shadow mode first. |
| 2 | A preview mode that places events in the bot's real channels, so placement errors reproduce; a data snapshot for errors that depend on the bot's data. |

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
- a risk flag: `bot_insights.risk` is review, or the profiler was refused;
- a moderation breaker tripped in the last 7 days;
- its owner had a camel-builder turn refused by the provider (in the 14 days `ops_events` keeps);
- fewer than 2 failures of that kind;
- the owner touched the bot in the last 30 minutes.

It reads only. Nothing is attempted in phase 0, and `heal` without `--dry` refuses.
