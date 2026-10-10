# Writing a bot: storage

Every bot has its own SQLite database, reached through `ctx.sql` and `ctx.kv`. The builder agent's instructions include
this page.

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

- Each handler run (a message, a command, a button, a schedule) is one **event**, and all its SQL is one unit: when
  the handler returns, its writes are saved together; when it throws, none of them are.
- `ctx.sql.transaction` is a smaller unit inside the event. Only one can be open at a time (no nesting); one the
  handler leaves open is rolled back.
- **Discord actions are not transactional.** `ctx.reply`, `ctx.discord.*`, `ctx.fetch`, `ctx.ai`, `ctx.transcribe` and
  `ctx.images` happen when you call them, so you can send a message and then edit it. If the handler later throws, or
  (rarely) its writes cannot be saved, the message stays sent. Write first, then reply, when the reply announces a write ("Saved!").
- An event whose save fails is not run again; the user can repeat the command.

## Schedules and alarms

- A schedule (the manifest's, or `ctx.schedule.every`) and an alarm (`ctx.schedule.at`) each run the `schedule`
  handler as an event, on whichever node owns the bot. Their names are one namespace per bot: setting a name replaces
  the schedule or alarm that had it (a manifest schedule changes only with a release), and `ctx.schedule.cancel`
  removes either.
- A repeating schedule fires at most once per time. An alarm fires once: the node that runs it deletes it as the event
  starts, and only the claim that still holds it may, so two nodes never both run it, and one cancelled or replaced
  in the meantime does not run. An alarm whose event could not reach its node (a deploy, a node lost) is claimed
  again 30 s later, up to 10 times.
- A handler that fails is not run again, for either kind; neither runs while the bot is paused (an alarm is retried
  as above, then dropped).
- One due while the service was down fires when it is back, late: the event's `scheduledAt` is when it was due and
  `firedAt` when it ran. A repeating schedule fires once for all the times it missed.
- Limits: 25 repeating schedules of the bot's own and 200 pending alarms; an alarm 1 s to a year ahead; `data` 4 KB
  of JSON.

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
- `PRAGMA`s, except these, read only: `table_info`, `table_xinfo`, `table_list`, `index_list`, `index_info`,
  `index_xinfo`, `foreign_key_list`, `foreign_key_check`, `integrity_check`, `quick_check`, `page_count`, `page_size`,
  `max_page_count`, `freelist_count`, `user_version`, `schema_version`, `data_version`, `collation_list`,
  `function_list`, `pragma_list`. (Setting `user_version` is refused: track schema versions in a table of your own.)

Everything else in SQLite works: `CREATE`/`ALTER`/`DROP` of tables, indexes, views and triggers, foreign keys (enforced,
with `ON DELETE CASCADE` and the rest), `UPSERT`, `RETURNING`, JSON functions, window functions and CTEs.

A good habit is to create tables on first use: `create table if not exists ...`.

## Limits

| Limit | Default | When it is hit |
| --- | --- | --- |
| Database size | 100 MB | the write fails with "The database is full" |
| One statement's run time | 1 s | it is interrupted; a write interrupted this way also undoes the whole event |
| Rows from one query | 10,000 | the query fails: add `LIMIT`, or page with `WHERE id > ?` |
| Bytes from one query | 4 MB | the query fails |
| Changes saved by one event | 16 MB | the event's writes are not saved |
| Integers | ±2^53 | larger values read back as an error: store them as text |
| One `ctx` call's arguments (a SQL row or kv value, a message, a prompt) | 128 KB of JSON | a `RangeError` naming the call: split a big value into several rows or keys, or send less at once |

## Errors

Storage refuses a call for one of these reasons (the event's outcome records which):

- `quota`: a size or row limit above;
- `timeout`: a statement ran past its time limit;
- `refused`: SQL from the list of refused statements;
- `lost_claim`: the bot moved to another server while the event ran; its writes were not saved.

Any other error is SQLite's own (a typo, a missing table, a `UNIQUE` or `NOT NULL` constraint) and fails only that
statement: catch it to carry on.
