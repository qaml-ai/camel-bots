# Writing a bot: storage, channels, history, moderation and roles

Every bot has its own SQLite database: `ctx.sql` (`exec`, `query`, `transaction`) and `ctx.kv` (`get`, `set`,
`delete`, `list`: JSON values in a `kv` table of the same database).

## The API

```js
await ctx.sql.exec("insert into scores (user, points) values (?, ?)", event.user.id, 10); // → { changes, lastInsertRowid }
await ctx.sql.transaction(async sql => { /* sql.exec, sql.query */ }); // all or nothing: a throw inside rolls it back
```

Parameters are strings, numbers, bigints, `null` or bytes; use `?` placeholders, never string concatenation. Await
each call before the next (calls run one at a time).

## How events and your writes fit together

- Each handler run (a message, a command, a button, a schedule) is one **event**, and all its SQL is one unit: saved
  when the handler returns, none when it throws. `ctx.sql.transaction` is a smaller unit inside it (no nesting; one
  left open is rolled back).
- Messages reach a bot only when its code has a `message` handler: a bot of slash commands alone gets no events, and
  no Activity rows, for the chat in its channels, its DMs or replies to it.
- **Discord actions are not transactional.** `ctx.reply`, `ctx.discord.*`, `ctx.fetch`, `ctx.ai` and the like happen
  when called, and stay done if the handler then throws (or its writes can't be saved). Write first, then reply, when
  the reply announces a write ("Saved!"). An event whose save fails is not run again.

## Schedules and alarms

- Schedules (the manifest's, or `ctx.schedule.every`) and alarms (`ctx.schedule.at`) run the `schedule` handler as
  events, under one namespace of names per bot: setting a name replaces either kind, `cancel` stops either (a manifest
  schedule changes only with a release). A schedule fires at most once per time; an alarm once.
- A handler that fails is not run again (write what it must not lose before it acts); none run while the bot is
  paused. One due during an outage fires late (`scheduledAt`, `firedAt`), once for all the times it missed.

## Rules for your SQL

One statement per call. Refused, with a message saying why:

- **Every table needs a `PRIMARY KEY`**: `id INTEGER PRIMARY KEY`, or a key declared `NOT NULL` (`name TEXT PRIMARY
  KEY NOT NULL`, `PRIMARY KEY (a, b)` with both `NOT NULL`), or `WITHOUT ROWID`. A text key allowing `NULL` is refused.
- `CREATE TABLE ... AS SELECT` (create, then `INSERT INTO ... SELECT`); `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`,
  `RELEASE` (use `ctx.sql.transaction`); `ATTACH`, `DETACH`, `VACUUM`, `ANALYZE`, `load_extension()`; `TEMP` tables,
  views, triggers and indexes; virtual tables (`fts5` too); `PRAGMA`s but reading ones (`table_info`, `index_list`,
  ...; track schema versions in a table, not `user_version`).

Everything else in SQLite works (views, triggers, foreign keys, `UPSERT`, `RETURNING`, JSON, window functions, CTEs).
Create tables on first use: `create table if not exists ...`.

## Limits

A database holds 100 MB ("The database is full"). A statement runs 1 s (a write cut off undoes the whole event); a
query returns 10,000 rows and 4 MB (add `LIMIT`, or page with `WHERE id > ?`). An event saves 16 MB of changes (else
none). Integers past ±2^53 read back as an error: store them as text. One `ctx` call's arguments (a row, a kv value, a
message) are 128 KB of JSON (a `RangeError`: split it, or send less at once).

## Errors

Storage refuses a call for `quota` (a limit above), `timeout`, `refused` (SQL above) or `lost_claim` (the bot moved
mid-event; its writes were not saved): the event's outcome says which. Any other error is SQLite's own (a typo, a
constraint) and fails only that statement: catch it to carry on.

## Threads, channels and history

`channels: true` (Manage Channels, Manage Threads: `createThread`, `editThread`, `createChannel`, `deleteChannel`,
`addMember`, `removeMember`) and `history: true` (`fetchMessages`) are in the manifest; the person sees them when
publishing. The bot's channels: those it is in or made, and their threads. A ticket is a private thread in the bot's
channel (every message there reaches the bot), or a private channel with its own `members`, `roles` and
`permissions` (there, only messages addressing the bot reach it; commands and buttons work anywhere; with
`roles: true`, `addMember` and `setPermissions` change it later). 200 live channels per server (50 per category), 10
creates a minute; a retried create returns the same, so store its id. Previews make nothing (the test channel shows
what it did); `fetchMessages` reads the test channel.

## Moderation, roles, reactions and members

Build moderation, verification and role bots; never refuse or fake them. `moderation: true` (`kick`, `ban`, `unban`,
`timeout`; Kick, Ban and Timeout Members) and `roles: true` (`addRole`, `removeRole`, its own roles' `createRole`,
`editRole`, `deleteRole`; Manage Roles); `listRoles` and `fetchMember` with either. Tell the person to grant these and
put the bot's role above the roles and members it manages (Server Settings > Roles).

- 30 a minute; each in the audit log (with its `reason`) and the bot's logs, once per event. Discord's refusals (a
  missing permission, with a link to grant it; a role above the bot's) throw: catch them and tell the user.
- `reactions: true` and a `reaction` handler (both or neither): add or remove, its `emoji` and `message.id`, in its
  channels and on its messages, never bots'. Reaction roles: keep message and emoji → role in `ctx.kv`.
- `members: true` and a `member` handler: join or leave; no channel. It is Discord's Server Members intent: an own app
  needs `enable_server_members` (the person approves; under 100 servers) or its portal (Bot); the camel app has it
  while Discord allows (approval past 100 servers).
- Previews do nothing (the test channel says what they would do); `listRoles` gives sample roles.
