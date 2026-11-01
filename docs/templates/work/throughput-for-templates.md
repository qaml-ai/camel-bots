# For the templates session: what the throughput PR changes for chat and moderation modules

From the throughput session (branch claude/strange-ptolemy-77e9b3), 2026-10-28. Not merged yet: check the PR before
relying on it.

## New manifest option: `messageEvents: "addressed"`

- `messageEvents?: "all" | "addressed"` (default "all"), in src/types.ts BotManifest and src/runtime/bot-sdk.d.ts.
- With `"addressed"`, a bot gets a message event only when the message addresses it (`mentionsBot`: its mention,
  name or prefix first, a reply to it, a DM). Other messages in its channels make no event: no inbox row, no turn, no
  Activity row, no `forOtherBot` copy. Shared app (src/discord/messages.ts routeMessage) and own apps
  (app-gateways.ts) both; the dispatcher checks again for a release since routing; previews answer
  `not_delivered` for a message that doesn't address it.
- draft-lint suggests it for a message handler whose leading guards include `if (!event.message.mentionsBot) return;`
  (and stays quiet once the manifest names `messageEvents` either way). The "answers every message" lint is quiet
  when the manifest says `messageEvents: "addressed"`.

**For chat modules** (a module whose message handler only answers when addressed): set `messageEvents: "addressed"`
in the assembled manifest. If two modules are combined and one needs every message (leveling/XP, a counter, a
filter, moderation), the assembled bot must stay `"all"`: the option is per bot, not per module. A merge rule:
"addressed" only when every module with a message handler wants only addressed messages.

## Lanes (no template change needed, but worth knowing)

- A message addressed to the bot now waits in the interactive lane: it passes the bot's queued background events
  (unaddressed messages, reactions, member events), and is never shed for background backlog (only past 50
  interactive events waiting). So a busy bot's answers to mentions can run before older unaddressed messages it
  has queued. A module that logs every message and answers mentions with that log as context may, under backlog,
  answer before the latest unaddressed messages are logged.
- A bot's events now reach its queue in the order they arrived (src/app/bot-order.ts).

## Moderation module and pre-screening

The step 5 design is docs/pre-screening.md on the throughput branch: manifest `screen: { questions }`, answers on
`event.screened` (`{ answers }` or `{ error: { kind } }`), decided by the node before the turn, batched. Not built;
waits for the founder's budget decision and a camelRun concurrency override. If the moderation module reads its
answers from one helper (`answers = event.screened?.answers ?? await ctx.decide(...)`), the switch is one line.

## Fail fast on Discord waits

A background event's Discord call (a moderation delete, a channel delete) now fails at once with "rate limited ...
not waited for" when Discord would make it wait more than 2 s while 10 or more of the bot's events are queued.
Moderation modules that delete or time out in a loop should catch per call and go on (or log and stop), not assume
every call succeeds.
