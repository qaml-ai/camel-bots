# Writing a bot: storage, channels, history, moderation and roles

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

Parameters: strings, numbers, bigints, `null` or bytes (`Uint8Array`), by `?` placeholders, never concatenated.
Await each call before the next (or use `transaction`): calls run one at a time.

## How events and your writes fit together

- Each handler run (a message, a command, a button, a schedule) is one **event**, and all its SQL one unit: saved
  together when the handler returns, none when it throws. `ctx.sql.transaction` is a smaller unit inside it (no
  nesting; one left open is rolled back).
- Messages reach a bot only with a `message` handler: one of slash commands alone gets no events (nor Activity rows)
  for its channels' chat, its DMs or replies to it. In its channels it gets every message, so one that should answer
  only when addressed checks `event.message.mentionsBot` (its mention, name or prefix, a reply to it, a DM).
- **Several camel bots in one server (the shared camel app).** They are all one Discord user, @camelBot, so an
  @mention alone can't say which: `mentionsBot` is true for one bot only. A message is a bot's when it starts with its
  name or prefix (`@camelBot mochi roll`, `mochi, roll`, `m!roll`) or replies to its message. A bare `@camelBot hi` is
  the one bot that could answer it (bots with a `message` handler, those in the channel first); of several, the last
  to post in that channel (or the thread's parent), else the first added to the server. Every other bot in the
  channel still gets the message, with `mentionsBot: false` and `forOtherBot: true`. A bot answering messages starts
  its `message` handler with this, always (another may join later), unless it should see every message (moderation,
  logging):

  ```js
  async message(event, ctx) {
    if (event.message.forOtherBot) return; // "rex, sit", a reply to rex, or an @camelBot that is rex's
    await ctx.agent(event.channel).send(event.message.content, { stream: true });
  }
  ```

  There each bot's channel messages show its own name and picture, and `ctx.reply` starts with a link to the message
  (not a Discord reply). Under its own app a bot has its own @name, and `forOtherBot` is never set. On either app, `forOtherBot` is absent when the server has only this bot.
- **Discord actions are not transactional.** `ctx.reply`, `ctx.discord.*`, `ctx.fetch`, `ctx.ai` and the like happen
  when called, and stay done if the handler then throws (or, rarely, its writes can't be saved). Write first, then
  reply, when the reply announces a write ("Saved!"). An event whose save fails isn't run again.

## Schedules and alarms

- A schedule (the manifest's, or `ctx.schedule.every`) and an alarm (`ctx.schedule.at`) each run the `schedule`
  handler as an event; their names are one namespace per bot (a manifest schedule changes only with a release).
- A repeating schedule fires at most once per time; an alarm once, and not once cancelled or replaced.
- A failed handler isn't run again, for either (write what it must not lose before it acts); neither runs while the
  bot is paused.
- One due while the service was down fires late, when it's back (`scheduledAt` when due, `firedAt` when run); a
  repeating one fires once for all the times it missed.

## Rules for your SQL

Each call takes one statement. These are refused, with a message saying why:

- **Every table needs a `PRIMARY KEY`**: `id INTEGER PRIMARY KEY` (`AUTOINCREMENT` optional), or a key declared
  `NOT NULL` (`name TEXT PRIMARY KEY NOT NULL`, `PRIMARY KEY (a, b)` with both `NOT NULL`), or `WITHOUT ROWID`. A text
  key that allows `NULL` is refused.
- `CREATE TABLE ... AS SELECT`: create the table, then `INSERT INTO ... SELECT`.
- Transaction statements (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`): use `ctx.sql.transaction`.
- `ATTACH`, `DETACH`, `VACUUM`, `ANALYZE`, `load_extension()`.
- `TEMP` tables, views, triggers and indexes.
- Virtual tables, including full-text search (`fts5`).
- `PRAGMA`s, except reading ones like `table_info`, `table_list`, `index_list`, `foreign_key_list` and
  `integrity_check`. (Setting `user_version` is refused: track schema versions in a table of your own.)

Everything else in SQLite works: views, triggers, enforced foreign keys, `UPSERT`, `RETURNING`, JSON and window
functions, CTEs. Create tables on first use: `create table if not exists ...`.

## Limits

A database holds 100 MB ("The database is full" past it). A statement runs 1 s at most (a write cut off undoes the
whole event); a query returns 10,000 rows and 4 MB at most (add `LIMIT`, or page with `WHERE id > ?`). An event saves
16 MB of changes at most (else none). Integers past ±2^53 read back as an error: store them as text. One `ctx` call's
arguments (a row, a kv value, a message) are 128 KB of JSON at most (a `RangeError`: split it, or send less at once).

## Errors

Storage refuses a call for `quota` (a limit above), `timeout`, `refused` (SQL from the list above) or `lost_claim`
(the bot moved while the event ran; its writes weren't saved): the event's outcome says which. Any other error is
SQLite's own (a typo, a constraint) and fails only that statement: catch it to carry on.

## Threads, channels and history

The manifest declares `channels: true` (threads and channels: Manage Channels, Manage Threads) and `history: true`
(reading messages); the person sees them when publishing. The bot's channels: those it is in or made, and their
threads. A ticket is a private thread in the bot's channel: every message there reaches the bot. One asked for in a
thread is made in that thread's channel. `fetchMessages` reads only the bot's channels, not a command's others.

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
  a made channel's people later; its app gives only permissions it has. There, only messages addressing the bot reach
  it (commands and buttons work anywhere).
- 200 live channels per server (50 per category), 10 creates a minute. A retried create returns the same: store its id.
- `manageChannels: true`: any channel in its servers. `getChannel`, `editChannel`, `lockChannel`, `hideChannel`,
  `cloneChannel`, `deleteChannel`, `setPermissions` (@everyone: `{ role: event.guild }`). /nuke: clone, then delete.
- Previews make nothing (the test channel shows what it did); `fetchMessages` reads the test channel.

## Moderation, roles, reactions and members

Build moderation, verification and role bots; never refuse or fake them. `moderation: true` (kick, ban, timeout;
servers are asked for Kick, Ban and Timeout Members) and `roles: true` (Manage Roles). Tell the person to grant these
and put the bot's role above the roles and members it manages (Server Settings > Roles).

```ts
await ctx.discord.ban(g, user, { reason: "spam", deleteMessageSeconds: 3600 }); // kick, unban alike; g = event.guild!
await ctx.discord.timeout(g, user, 600, { reason }); // seconds or a Date; null lifts it
await ctx.discord.addRole(g, user, roleId, { reason }); // removeRole
const r = await ctx.discord.createRole({ name: "Verified", permissions: ["view", "send"] }); // editRole, deleteRole: its own
const roles = await ctx.discord.listRoles(g); const m = await ctx.discord.fetchMember(g, user); // m: { roles, joinedAt } | null
```

- 30 a minute; each in the audit log (with its reason) and the bot's logs, once per event. Discord's refusals (a
  missing permission, with a link to grant it; a role above the bot's) throw: catch them, tell the user.
- `reactions: true` and a `reaction` handler (both or neither): `event.action` "add" or "remove", `event.emoji` ("✅"
  or `<:name:id>`), `event.message.id`; in its channels and on its messages, never bots'. Reaction roles: keep
  message and emoji → role in `ctx.kv`.
- `members: true` and a `member` handler: `event.action` "join" or "leave"; no channel. Discord's Server Members
  intent: for an own app, `enable_server_members` (the person approves it) or its portal (Bot), until the app needs
  Discord's review; the camel app has it while Discord allows.
- `messages: true`: `deleteMessage`, `deleteMessages` (anyone's; a purge) and `dm`. `moderation` has `setNickname`.
  `edits: true`: the `messageEdited` and `messageDeleted` handlers.
- Previews do nothing (the test channel says what they would do); `listRoles` gives sample roles.
