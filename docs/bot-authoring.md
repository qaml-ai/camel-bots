# Writing a bot

Per-server setup (channels, roles): `manifest.config` (`ctx.config`), set by admins in Settings; no setup commands or fixed ids (`read_guide` storage). Web pages: `read_guide` pages.

## The API

A bot has a SQLite database (`ctx.sql`) and key-value store (`ctx.kv`): `read_guide` storage; every new bot: `read_guide` server-data.
Values go in `?` parameters, not the text. Await each call: they run one at a time.
`ctx.commandPrefix`: the bot's name on the shared app ("mochi" for `/mochi end`), "" on its own app (`/end`).
AI errors have `error.limit === "day"` when the owner's AI is used up, and `error.backAt` (epoch ms, when known) says when it comes back by itself (`read_guide` ai).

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

## Schedules and alarms
<!-- index: schedules: later, repeating: schedules, alarms -->

- Schedules (manifest or `ctx.schedule.every`: UTC cron or ms >= 60000; `scope: "guild"` fans out 1 event/server) and
  alarms (`ctx.schedule.at`) run `schedule` (one namespace/bot). Alarms fire once unless cancelled or replaced.
- Failed runs aren't retried (write first); none run while paused; missed runs fire late (`scheduledAt`, `firedAt`).
  Check `ctx.timeLeftMs() < 5_000` in long loops and continue via `ctx.schedule.at`.

## Rules for your SQL

One statement per call. Refused, saying why: a table without a `PRIMARY KEY` (`id INTEGER PRIMARY KEY`, or a key
declared `NOT NULL`); `CREATE TABLE ... AS SELECT`; `BEGIN`/`COMMIT` (use `ctx.sql.transaction`); `ATTACH`, `VACUUM`
and the like; `TEMP` objects; virtual tables (`fts5`); setting `PRAGMA`s. Create tables on first
use (`create table if not exists`).

## Limits

A database holds 400 MiB. A UTC day takes 250,000 rows written and 100,000,000 scanned, then writes or reads throw
until 00:00 UTC. At most: 500,000 rows scanned an event, 1 s a statement (a write cut off undoes the event), 10,000
rows and 4 MB a query (page by `WHERE id > ?`), 16 MB changed an event, 128 KB of JSON a `ctx` call. Integers
past ±2^53 (Discord ids) read back as an error: store them as text. Storage errors: `quota`, `timeout`, `refused`,
`lost_claim` (moved mid-event; nothing saved); SQLite's own fail only that statement: catch them to carry on.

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
  Owners and editors can raise limits in Safety limits.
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
