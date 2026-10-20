# Writing a bot

## The API

Every bot has its own SQLite database: `ctx.sql.exec(sql, ...params)` (→ `{ changes, lastInsertRowid }`),
`ctx.sql.query(sql, ...params)` (→ rows), `ctx.sql.transaction(async sql => ...)` (a throw rolls it back), and
`ctx.kv.get/set/delete/list(prefix)` (JSON values; `list` 1000 at most). Values go in `?` parameters, never in the
text. Await each call before the next: they run one at a time.

## How events and your writes fit together

Editing a layout message without `files` keeps its uploaded attachments: its gallery, thumbnail and file components
may still use `attachment://<name>`. Supplying new files replaces the attachments; references must name those files.

- Each handler run is one event, and all its SQL one unit: saved when the handler returns, none when it throws.
  Transactions don't nest.
- Messages reach a bot only with a `message` handler. In its channels it gets every message: one answering only when
  addressed checks `event.message.mentionsBot` (its mention, name or prefix, a reply to it, a DM). A server's staff can
  add it to all channels there: then every channel and thread its app can view is one of its channels.
- Slash commands work in servers. Under the bot's own Discord app, a command with `dms: true` works in DMs with it too
  (`event.guild` null); not with `requires`. The camel app's never do.
- **Several camel bots in one server share one @camelBot**, so a message is one bot's when it starts with its name or
  prefix (`mochi, roll`) or replies to its message; every other bot there gets it with `forOtherBot: true`. A bot
  answering messages starts its `message` handler with this (another may join later), unless it must see every
  message (moderation, logging): `if (event.message.forOtherBot) return;`.
- **Discord actions are not transactional**: `ctx.reply`, `ctx.discord.*` and the like stay done if the handler then
  throws. Write first, then reply when the reply announces a write. A failed event isn't run again.

## Schedules and alarms

- Schedules (the manifest's, `ctx.schedule.every`) and alarms (`ctx.schedule.at`) run the `schedule` handler; their
  names share one namespace per bot. An alarm fires once, not once cancelled or replaced.
- A failed run isn't retried (write what it must not lose before it acts); none run while the bot is paused. One
  missed while the service was down fires once, late (`scheduledAt`, `firedAt`).

## Rules for your SQL

One statement per call. Refused, saying why: a table without a `PRIMARY KEY` (`id INTEGER PRIMARY KEY`, or a key
declared `NOT NULL`); `CREATE TABLE ... AS SELECT`; `BEGIN`/`COMMIT` (use `ctx.sql.transaction`); `ATTACH`, `VACUUM`
and the like; `TEMP` objects; virtual tables (`fts5`); setting `PRAGMA`s. Everything else in SQLite works. Create
tables on first use (`create table if not exists`).

## Limits

A database holds 100 MB. A statement runs 1 s at most (a write cut off undoes the event); a query returns 10,000 rows
and 4 MB at most (`LIMIT`, or page with `WHERE id > ?`). An event saves 16 MB of changes at most. Integers past ±2^53
(Discord ids) read back as an error: store them as text. One `ctx` call's arguments are 128 KB of JSON at most.
Storage errors are `quota`, `timeout`, `refused` or `lost_claim` (the bot moved mid-event; nothing saved); SQLite's
own fail only that statement: catch them to carry on.

## Threads, channels and history

`channels: true` (Manage Channels, Manage Threads) and `history: true` (reading messages) in the manifest. The bot's
channels: those it is in or made, and their threads; every message in them reaches it. A ticket is a private thread
in the bot's channel (`createThread`; one asked for in a thread is made in its channel) or a private channel
(`createChannel` with `members`, `roles`, `permissions`); `editThread(id, { archived, locked })` closes a thread.
`fetchMessages` reads only the bot's channels.

- With `roles: true` too, `addMember`, `removeMember` and `setPermissions` change a made channel's people later.
- 200 Discord actions per event and 200 per 10 s per bot. Creates (threads, channels and roles together) have a
  further cap of 100 per 20 s per bot. Discord's own rate limits still apply; creates wait only while the event has
  time left. For larger setups, continue from `ctx.schedule.at`. A retried create returns the same: store its id.
- 200 live channels the bot made per server (50 per category). This resource cap is separate from the action rates.
  Role creates also count toward the moderation rate below.
- `manageChannels: true`: any channel in its servers (@everyone is `{ role: event.guild }`). /nuke: clone, then delete.

## Moderation, roles, reactions and members

Build moderation, verification and role bots; never refuse or fake them. `moderation: true` (kick, ban, timeout,
nicknames) and `roles: true` (Manage Roles): what servers must grant is `save`'s `servers`. The bot's role must be above
roles it gives or takes and members it acts on; a channel's permissions need no role order. `editRole`'s `position`
orders roles it made (under its own). What acts on members checks
who used it (`requires`, or their roles by `fetchMember`); never open it to everyone, even as a workaround.

- 30 actions a minute, each in the audit log with its reason. Discord's refusals (a missing permission, a role above
  the bot's) throw: catch them, tell the user.
- `reactions: true` with a `reaction` handler (both or neither); never bots' reactions. Reaction roles: keep message
  and emoji → role in `ctx.kv`.
- `members: true` with a `member` handler (join, leave; no channel). An own app needs `enable_server_members` (the
  person approves it); the camel app has it while Discord allows.
- `messages: true`: `deleteMessage`, `deleteMessages` (anyone's; a purge) and `dm`. `moderation` has `setNickname`.
  `edits: true`: the `messageEdited` and `messageDeleted` handlers.
- Previews make and change nothing in Discord (the test channel says what they would do), but keep the roles and
  channels the bot made and the roles it gave until a reset; `listRoles` adds sample roles, `fetchMessages` reads the
  test channel. Never weaken code that's right live to pass a preview: say what it couldn't show.
- Voice: `listen: true` joins calls muted; its `speech` handler gets transcripts. With `speak: true` a realtime voice
  model talks as the bot's persona (its first agent's instructions, the join's `style`), asking that agent for more;
  code never writes what it says (no `ctx.voice.say`, `converse`, `voiceReplies`, `speechEvents`, `followUpSeconds`).
  Give talking bots `autoJoin: true`: join when a person enters (`/join`, `/leave` are extras).
  Never recall IDs: use `search_voices` IDs. Offer 2–3 previews or pick; save name, previewUrl, publicOwnerId.
  For a character voice: `voiceCharacter: { provider: "elevenlabs", id: "<voice_id>" }`; `read_guide` voice-character.
  Before building or changing a voice bot, `read_guide` voice.
