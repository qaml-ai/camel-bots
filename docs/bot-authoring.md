# Writing a bot

Per-server setup (channels, roles): `manifest.config` (`ctx.config`), set by admins in Settings; no setup commands or fixed ids (`read_guide` storage). Web pages: `read_guide` pages.

## The API

A bot has a SQLite database (`ctx.sql`) and key-value store (`ctx.kv`): `read_guide` storage; every new bot: `read_guide` server-data.
Values go in `?` parameters, not the text. Await each call: they run one at a time.
`ctx.commandPrefix`: the bot's name on the shared app ("mochi" for `/mochi end`), "" on its own app (`/end`).
AI errors' `error.limit === "day"`: today's budget is used up (`read_guide` ai).

## How events and your writes fit together

- Each handler run is one event, and all its SQL one unit: saved when the handler returns, none when it throws.
  Transactions nest (savepoints).
- Messages reach a bot only with a `message` handler. In its channels it gets every message; one answering only when
  addressed sets `messageEvents: "addressed"` and gets only those (`mentionsBot`: its mention, name or prefix, a reply
  to it, a DM). A server's staff can add it to every channel and thread there its app can view.
  Optional: `event.parent` is a thread's parent channel; `event.message.mentionsEveryone` means @everyone/@here actually pinged.
- Slash commands work in servers. Own app only, not with `requires`: `dms: true` adds DMs with it (`event.guild`
  null); `userInstall: true`, "Add to my apps" (any server or DM; `event.context` "user": only ctx.reply).
- Buttons, selects and form submits carry `event.permissions`: the presser's channel permissions by name, all for
  the owner or an Administrator, absent in DMs. Check these before a restricted action; no lookup or manifest flag.
- **Several camel bots in one server share one @camelBot**, so a message is one bot's when it starts with its name or
  prefix (`mochi, roll`) or replies to its message; every other bot there gets it with `forOtherBot: true`. A bot
  answering messages starts its `message` handler with this (another may join later), unless it must see every
  message (moderation, logging): `if (event.message.forOtherBot) return;`.
- **Discord actions are not transactional**: `ctx.reply`, `ctx.discord.*` and the like stay done if the handler then
  throws. Write first, then reply when the reply announces a write. A failed event isn't run again.

## Commands and forms a server's manager sets

In a `ui.methods` handler, with `call.rights` `owner` or `manager`, `ctx.discord.setServerCommands(commands)` replaces
the commands in `call.guild.id` and returns their spelling: `/mochi rules` on Camel's app, `/rules` on its own app.
An own app's page commands replace guild commands registered in that server outside camelBots.
Each has `name`, `description`, optional `ephemeral`, and optional `form` naming a form. Save forms first with
`ctx.discord.setServerForms({ name: { title, fields } })`; a stored form overrides the manifest's of that name in this
server. Before removing a form, change any stored command that names it; otherwise the save is refused with the
command's name. Other events, data handlers and member calls are refused with words a page can show.

At most 10 commands and 10 forms per server; forms together fit in 16 KB of JSON. Commands and forms share 20 changes
an hour; saving an unchanged set costs nothing. Own apps may try 50 new command names per server per UTC day,
with retries of the same desired revision charged only once. Keep existing names or wait when that limit is reached.
The manifest wins on release: clashing page commands and last ones that don't fit Discord's limits are left out.
Other nodes see a change within 10 seconds.
A form changed while open must be opened again. Leaving the server removes its sets. Previews keep their own sets
until the test data is reset and send nothing to Discord.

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

A database holds 400 MiB. A statement runs 1 s at most (a write cut off undoes the event); a query returns 10,000 rows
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

`pingRoles: [roleId]` selects role pings per message; `ctx.discord.getRole(guild, role)` reads `mentionable` without capabilities (`read_guide` replies).
`ctx.discord.botRole(guild?)` reads the app's top role: check before moderating (`roles` or `moderation`; `read_guide` moderation).
`ctx.discord.dm(user, message, { guild }?)` needs `messages`, except Chat in DMs clicks and server owners (`read_guide` replies).

- 30 actions a minute, each in the audit log with its reason. Discord's refusals throw: catch them, tell the user.
  Only the owner raises limits, in the bot's Settings.
- Pings users; roles with `mentionRoles: true`, @everyone/@here with `mentionEveryone: true` (3/channel/hour).
- `reactions: true` with a `reaction` handler (both or neither); never bots' reactions. Reaction roles: keep message
  and emoji → role in `ctx.kv`.
- `members: true`: `member` handler; own apps: `enable_server_members`. `presence: true`
  (statuses, vanity roles): `getPresence`, `presence` handler. Own apps only.
- `messages: true`: `deleteMessage`, `deleteMessages` (anyone's; a purge) and ordinary `dm` calls.
  `edits: true`: the `messageEdited` and `messageDeleted` handlers.
- Previews change nothing in Discord (the test channel says what they would do), but keep the roles and channels
  the bot made and roles it gave until a reset; `listRoles` adds sample roles, `fetchMessages` reads the
  test channel. Never weaken code that's right live to pass a preview: say what it couldn't show.
- Voice: `listen: true` joins calls muted (`speech` handler: transcripts); `speak: true` talks through a realtime model
  as its persona (its first agent's instructions); code may `ctx.voice.say/prompt/play` (`playAudio`). Give
  talking bots `autoJoin: true`. Never recall voice IDs: use `search_voices` IDs; save name, previewUrl, publicOwnerId.
  Before building or changing a voice bot, `read_guide` voice (`voiceCharacter`: `read_guide` voice-character).
