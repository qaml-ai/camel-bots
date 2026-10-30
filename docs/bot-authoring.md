# Writing a bot

## The API

Every bot has its own SQLite database (`ctx.sql`) and JSON key-value store (`ctx.kv`): `read_guide` storage.
Values go in `?` parameters, never in the text. Await each call before the next: they run one at a time.
`ctx.commandPrefix` is the bot's current name on the shared app (`"mochi"` for `/mochi end`), or `""` on its own app (`/end`).

`ctx.decide` draws on its own small daily allowance first ($0.25 per bot per UTC day by default), then the bot's
AI budget. Previews use the builder's daily budget. When today's AI budget is used up, errors from `ctx.ai`,
`ctx.decide`, `ctx.transcribe`, `ctx.images.generate` and `ctx.agent().send` have `error.limit === "day"`.
Agent events keep `error.code === "budget"`; `error.limit` distinguishes `"day"` from the turn's own `"turn"` limit.
With a partial answer, `stopped === "budget"` has the same distinction in `stoppedBy`. Older platforms may omit these fields.

## How events and your writes fit together

- Each handler run is one event, and all its SQL one unit: saved when the handler returns, none when it throws.
  Transactions nest (savepoints).
- Messages reach a bot only with a `message` handler. In its channels it gets every message; one answering only when
  addressed sets `messageEvents: "addressed"` and gets only those (`mentionsBot`: its mention, name or prefix, a reply
  to it, a DM). A server's staff can add it to every channel and thread there its app can view.
  A message in a thread has `event.parent`, its parent channel. `event.message.mentionsEveryone` is true only when
  Discord says an @everyone or @here actually pinged. Both fields are optional.
- Slash commands work in servers. Own app only, not with `requires`: `dms: true` adds DMs with it (`event.guild`
  null); `userInstall: true`, "Add to my apps" (any server or DM; `event.context` "user": only ctx.reply).
- **Several camel bots in one server share one @camelBot**, so a message is one bot's when it starts with its name or
  prefix (`mochi, roll`) or replies to its message; every other bot there gets it with `forOtherBot: true`. A bot
  answering messages starts its `message` handler with this (another may join later), unless it must see every
  message (moderation, logging): `if (event.message.forOtherBot) return;`.
- **Discord actions are not transactional**: `ctx.reply`, `ctx.discord.*` and the like stay done if the handler then
  throws. Write first, then reply when the reply announces a write. A failed event isn't run again.

## Messages and mentions

`ctx.reply`, `ctx.discord.send` and `ctx.discord.edit` take the same message: a string, content with embeds and
components, or a layout. To ping selected roles on one message, add `pingRoles: [roleId]` and write `<@&roleId>` in
its content (or layout text). For example:

```ts
await ctx.discord.send(channel, { content: `<@&${roleId}> An alert needs your attention.`, pingRoles: [roleId] });
```

`pingRoles` needs no manifest capability. It takes at most 10 Discord role ids; duplicates are dropped and invalid
values fail validation. Only those roles may ping; other role mentions still show. Users ping as before. Discord
checks the role's `mentionable` setting and the app's permissions. For persona messages, the platform keeps only
mentionable roles of that server, and drops all role pings if it cannot read the roles. The server's @everyone role
id is always left out. Without the list, persona messages still ping users only. DMs never ping roles.
Command and component replies support it too; edits accept it but Discord does not ping again.

The existing manifest flag `mentionRoles: true` keeps its bot-wide behavior for app messages: every role mentioned
may ping, even on a message with `pingRoles`. Use the per-message field without that flag for selected pings.
`@everyone` and `@here` still need `mentionEveryone: true` and stay limited to 3 messages per channel per hour;
persona messages never ping them.

`ctx.discord.getRole(guild, role)` returns `{ id, name, mentionable }`, or `null` when the role is not in that server.
It needs no `roles` or `moderation` capability. Pass `undefined` for `guild` to use the event's server, or the bot's
only server if the event has none. `listRoles(guild)` still needs `roles` or `moderation`.

## Schedules and alarms
<!-- index: schedules: later, repeating: schedules, alarms -->

- Schedules (the manifest's or `ctx.schedule.every`: cron in UTC, or ms, 60000 at least) and alarms
  (`ctx.schedule.at`) run the `schedule` handler; their names share one namespace per bot. An alarm fires once, not once
  cancelled or replaced.
- A failed run isn't retried (write what it must not lose before it acts); none run while the bot is paused. One
  missed while the service was down fires once, late (`scheduledAt`, `firedAt`).

## Rules for your SQL

One statement per call. Refused, saying why: a table without a `PRIMARY KEY` (`id INTEGER PRIMARY KEY`, or a key
declared `NOT NULL`); `CREATE TABLE ... AS SELECT`; `BEGIN`/`COMMIT` (use `ctx.sql.transaction`); `ATTACH`, `VACUUM`
and the like; `TEMP` objects; virtual tables (`fts5`); setting `PRAGMA`s. Create tables on first
use (`create table if not exists`).

## Limits

A database holds 100 MB. A statement runs 1 s at most (a write cut off undoes the event); a query returns 10,000 rows
and 4 MB at most (`LIMIT`, or page with `WHERE id > ?`). An event saves 16 MB of changes at most. Integers past ±2^53
(Discord ids) read back as an error: store them as text. One `ctx` call's arguments are 128 KB of JSON at most.
Storage errors are `quota`, `timeout`, `refused` or `lost_claim` (the bot moved mid-event; nothing saved); SQLite's
own fail only that statement: catch them to carry on.

## Threads, channels and history

`channels: true` (Manage Channels, Manage Threads) and `history: true` (reading messages) in the manifest. The bot's
channels: those it is in or made, and their threads. For tickets and membership changes, `read_guide` channels.
- 200 Discord actions per event and per 10 s per bot; creates (threads, channels, roles) 100 per 20 s, waiting
  while the event has time; for more, use `ctx.schedule.at`. A retried create gives the same.
- 200 live channels the bot made per server (50 per category). Role creates count toward the moderation rate.
- `manageChannels: true`: any channel in its servers (@everyone is `{ role: event.guild }`). /nuke: clone, then delete.
- `pins`; `manageExpressions` (emojis, stickers; copy); `scheduledEvents`.

## Moderation, roles, reactions and members

Build moderation, verification and role bots; never refuse or fake them. `moderation: true` (kick, ban, timeout,
nicknames) and `roles: true` (Manage Roles): what servers must grant is `save`'s `servers`. The bot's role must be above
roles it gives or takes and members it acts on; a channel's permissions need no role order. `editRole`/`deleteRole`:
roles it made, or any under its own with `manageRoles: true`. What acts on members checks
who used it (`requires`, or their roles by `fetchMember`); never open it to everyone, even as a workaround.

`ctx.discord.botRole(guild?)` gives the app's highest role as `{ id, name, position }`, or null for only @everyone.
It needs `roles` or `moderation` and uses the same read budget as `listRoles`. On the shared app every bot is one
Discord user. Check its role against `listRoles` and `fetchMember` before sending a removal DM.

`ctx.discord.dm(user, message, options?)` needs `messages`, except for a Chat in DMs click or a server owner.
Pass `{ guild }` from a timer; without it, the event's server is used. The bot must be in that server.
Without `messages`, owner DM attempts are limited to one per bot and owner every 10 minutes, across restarts.
The cooldown throws a clear error. DMs still use the usual DM limit and must reach a member of the bot's servers.

- 30 actions a minute, each in the audit log with its reason. Discord's refusals throw: catch them, tell the user.
  Only the owner raises limits: `bots.camelai.com/bots/<id>?tab=settings`.
- Pings users; selected roles with `pingRoles` on a message (no capability), all mentioned roles with
  `mentionRoles: true`, @everyone/@here with `mentionEveryone: true` (3/channel/hour).
- `reactions: true` with a `reaction` handler (both or neither); never bots' reactions. Reaction roles: keep message
  and emoji → role in `ctx.kv`.
- `members: true`: `member` handler; own apps: `enable_server_members`. `presence: true`
  (statuses, vanity roles): `getPresence`, `presence` handler. Own apps only.
- `messages: true`: `deleteMessage`, `deleteMessages` (anyone's; a purge) and ordinary `dm` calls (the event's server owner and a `dmOpened` event's user need no flag).
  `edits: true`: the `messageEdited` and `messageDeleted` handlers.
- Previews change nothing in Discord (the test channel says what they would do), but keep the roles and channels
  the bot made and roles it gave until a reset; `listRoles` adds sample roles, `fetchMessages` reads the
  test channel. Never weaken code that's right live to pass a preview: say what it couldn't show.
- Voice: `listen: true` joins calls muted (`speech` handler: transcripts); `speak: true` talks through a realtime model
  as its persona (its first agent's instructions); code may `ctx.voice.say/prompt/play` (`playAudio`). Give
  talking bots `autoJoin: true`. Never recall voice IDs: use `search_voices` IDs; save name, previewUrl, publicOwnerId.
  Before building or changing a voice bot, `read_guide` voice (`voiceCharacter`: `read_guide` voice-character).
