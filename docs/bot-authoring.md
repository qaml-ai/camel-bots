# Writing a bot: storage, channels, history, moderation, messages and roles

Every bot has its own SQLite database, reached through `ctx.sql` and `ctx.kv`.

## The API

```js
await ctx.sql.exec("insert into scores (user, points) values (?, ?)", event.user.id, 10); // → { changes, lastInsertRowid }
const rows = await ctx.sql.query("select user, points from scores order by points desc limit 10"); // → [{ user, points }, ...]
await ctx.sql.transaction(async sql => {
  await sql.exec("update scores set points = points - ? where user = ?", 5, from);
  await sql.exec("update scores set points = points + ? where user = ?", 5, to);
}); // all or nothing: a throw inside rolls it back

await ctx.kv.set("config", { prefix: "!" }); // JSON values in a `kv` table of the same database
const config = await ctx.kv.get("config");    // undefined when missing
await ctx.kv.delete("config");
const entries = await ctx.kv.list("user:");   // [{ key, value }], by key, 1000 at most
```

Parameters are strings, numbers, bigints, `null` or bytes (`Uint8Array`); use `?` placeholders, never string concatenation.
Await each call before the next one (or use `transaction`); calls run one at a time.

## How events and your writes fit together

- Each handler run (a message, a command, a button, a schedule) is one **event**, and all its SQL is one unit: saved
  together when the handler returns, none when it throws. `ctx.sql.transaction` is a smaller unit inside it (no
  nesting; one left open is rolled back).
- **Discord actions are not transactional.** `ctx.reply`, `ctx.discord.*`, `ctx.fetch`, `ctx.ai` and the like happen
  when called, and stay done if the handler then throws (or, rarely, its writes can't be saved). Write first, then
  reply, when the reply announces a write ("Saved!"). An event whose save fails is not run again.

## Schedules and alarms

- A schedule (the manifest's, or `ctx.schedule.every`) and an alarm (`ctx.schedule.at`) each run the `schedule`
  handler as an event. Their names are one namespace per bot (a manifest schedule changes only with a release).
- A repeating schedule fires at most once per time; an alarm once, and not once cancelled or replaced.
- A handler that fails is not run again, for either kind; neither runs while the bot is paused.
- One due while the service was down fires when it is back, late (`scheduledAt` when due, `firedAt` when run); a
  repeating schedule fires once for all the times it missed.

## Rules for your SQL

Each call takes one statement. These are refused, with a message saying why:

- **Every table needs a `PRIMARY KEY`.** Use `id INTEGER PRIMARY KEY` (or `INTEGER PRIMARY KEY AUTOINCREMENT`), or a
  key declared `NOT NULL`: `name TEXT PRIMARY KEY NOT NULL`, or `PRIMARY KEY (a, b)` with `a` and `b` `NOT NULL`, or a
  `WITHOUT ROWID` table. A text key that allows `NULL` is refused.
- `CREATE TABLE ... AS SELECT`: create the table, then `INSERT INTO ... SELECT`.
- Transaction statements (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`): use `ctx.sql.transaction`.
- `ATTACH`, `DETACH`, `VACUUM`, `ANALYZE`, `load_extension()`.
- `TEMP` tables, views, triggers and indexes.
- Virtual tables, including full-text search (`fts5`).
- `PRAGMA`s, except reading ones like `table_info`, `table_list`, `index_list`, `foreign_key_list` and
  `integrity_check`. (Setting `user_version` is refused: track schema versions in a table of your own.)

Everything else in SQLite works: views, triggers, enforced foreign keys, `UPSERT`, `RETURNING`, JSON
and window functions, CTEs.

Create tables on first use: `create table if not exists ...`.

## Limits

| Limit | Default | When it is hit |
| --- | --- | --- |
| Database size | 100 MB | the write fails with "The database is full" |
| One statement's run time | 1 s | it is interrupted; a write interrupted this way also undoes the whole event |
| Rows from one query | 10,000 | the query fails: add `LIMIT`, or page with `WHERE id > ?` |
| Bytes from one query | 4 MB | the query fails |
| Changes saved by one event | 16 MB | the event's writes are not saved |
| Integers | ±2^53 | larger values read back as an error: store them as text |
| One `ctx` call's arguments (a row, a kv value, a message) | 128 KB of JSON | a `RangeError`: split a big value, or send less at once |

## Errors

Storage refuses a call for `quota` (a limit above), `timeout`, `refused` (SQL from the list above) or `lost_claim`
(the bot moved while the event ran; its writes were not saved): the event's outcome says which. Any other error is SQLite's own (a typo, a constraint) and fails only that
statement: catch it to carry on.

## Threads, channels and history

The manifest declares `channels: true` (threads and channels: Manage Channels, Manage Threads) and `history: true`
(reading messages); the person sees them when publishing. The bot's channels: those it is in or made, and their
threads. A ticket is a private thread in the bot's channel: every message there reaches the bot.

```ts
const t = await ctx.discord.createThread(event.channel, { name: `ticket-${n}`, members: [event.user.id] }); // private
await ctx.discord.addMember(t.id, staff); await ctx.discord.removeMember(t.id, user); // threads only
await ctx.discord.editThread(t.id, { archived: true, locked: true });
const page = await ctx.discord.fetchMessages(t.id, { limit: 100 }); // oldest first; `before: page[0].id` for more
const c = await ctx.discord.createChannel({ name: "ticket-7", members: [user], roles: [staff],
  permissions: [{ user, allow: ["attach"] }] }); // private
await ctx.discord.deleteChannel(c.id); // channels and threads it made
```

- With `roles: true` too, `addMember`, `removeMember` and `setPermissions(c.id, { user }, { deny: ["send"] })` change
  a made channel's people later. Its app gives only permissions it has. There, only messages that address the bot
  reach it (commands and buttons work anywhere).
- 200 live channels per server (50 per category), 10 creates a minute. A retried create returns the same: store its id.
- Previews make nothing (the test channel shows what it did); `fetchMessages` reads the test channel.

## Moderation, messages, roles, reactions and members

Build moderation, logging, verification and role bots; never refuse or fake them. `moderation: true` (kick, ban,
timeout, nickname: Kick Members, Ban Members, Timeout Members, Manage Nicknames), `roles: true` (Manage Roles) and
`messages: true` (anyone's messages, DMs: Manage Messages). Tell the person to grant these and to put the bot's role
above the roles and members it manages (Server Settings > Roles).

```ts
await ctx.discord.ban(g, user, { reason: "spam", deleteMessageSeconds: 3600 }); // kick, unban alike; g = event.guild!
await ctx.discord.timeout(g, user, 600, { reason }); // seconds or a Date; null lifts it
await ctx.discord.addRole(g, user, roleId, { reason }); // removeRole
const r = await ctx.discord.createRole({ name: "Verified", permissions: ["view", "send"] }); // editRole, deleteRole: its own
const roles = await ctx.discord.listRoles(g); const m = await ctx.discord.fetchMember(g, user); // m: { roles, joinedAt } | null
await ctx.discord.setNickname(g, user, "be nice", { reason }); // null resets it
await ctx.discord.deleteMessage(event.message.id, event.channel, { reason }); // anyone's, in its channels (messages)
await ctx.discord.deleteMessages(ids, event.channel); // a purge: 100 at most, under 14 days old
await ctx.discord.dm(user, "You were warned for spam."); // members of its servers; throws when their DMs are closed
```

- 30 a minute (deletes 60, DMs 10); each in the audit log (with its reason) and the bot's logs, once per event.
  Discord's refusals (a missing permission, with a link to grant it; a role above the bot's; DMs closed) throw: catch
  them and tell the user (DM before a kick or ban, in a try).
- `reactions: true` and a `reaction` handler (both or neither): `event.action` "add" or "remove", `event.emoji` ("✅"
  or `<:name:id>`), `event.message.id`; in its channels and on its messages, never bots'. Reaction roles: keep
  message and emoji → role in `ctx.kv`.
- `members: true` and a `member` handler: `event.action` "join" or "leave"; no channel. Discord's Server Members
  intent: for an own app, `enable_server_members` (the person approves it; under 100 servers) or its portal (Bot);
  the camel app has it while Discord allows (approval past 100 servers).
- `edits: true` and a `messageEdited` or `messageDeleted` handler (or both): in its channels. An edit has the new
  `event.message.content` (bots' edits never arrive); a delete only `event.messages` (ids). Nothing keeps old text: a
  mod log stores messages from its `message` handler (say so to the server) and looks them up.
- Previews do nothing (the test channel says what they would do); `listRoles` gives sample roles.
