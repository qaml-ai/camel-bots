# Bot storage: how it works and where it stops

For operators and contributors; bot authors want [bot-authoring.md](bot-authoring.md). The code is `src/storage/`, its
tables `migrations/002_storage.sql`.

- **One writer per bot.** A node owns a bot through a lease in `bot_owners` (session and epoch) while its heartbeat in
  `nodes` is live; any node takes a bot whose owner's heartbeat expired (default TTL 30 s). Every write the owner makes
  to Postgres is conditional on its epoch, so a node taken for dead cannot write once a successor has the bot.
- **Durable before acknowledged.** An event's writes (SQLite session changesets, schema changes as SQL, AUTOINCREMENT
  counters) become one record in `bot_log`, appended before the local commit. When `commitEvent` resolves they are in
  Postgres; the local file only ever holds what the log has.
- **At most once.** When an append fails without a clear outcome (a connection lost after Postgres committed), the
  event fails and is not retried, though its writes may have been kept. The node rebuilds the bot's file from the log
  before its next event, so the database stays consistent either way.
- **Snapshots.** Compaction uploads a gzipped `VACUUM INTO` copy to `snapshots/<bot>/<seq>-<epoch>.sqlite.gz`, then, in
  one short fenced transaction, records it in `bot_snapshots` and deletes the log records it covers. It runs after
  1000 records or 32 MB of them, and when a bot is released. The snapshot it supersedes stays for the collector.
- **Destroy.** `BotStore.destroy(bot)` (through `Dispatcher.destroy`, which forwards it to the bot's owner) deletes a
  bot's storage for good: its local file, then its log, snapshot record and ownership row in one transaction under its
  claim, then its snapshot objects. It takes the bot when no live node holds it, and it is idempotent. The API destroys
  a preview's old generation on reset, and a bot's live and preview stores when the bot is deleted.
- **Snapshot GC** (`snapshot-gc.ts`). Every hour, the node holding the `gc:snapshots` lease (an ownership row like a
  bot's) deletes snapshot objects `bot_snapshots` does not name: superseded ones, and uploads of owners fenced before
  recording them. It deletes only objects older than 24 h, keeps each existing bot's newest two (by log position, then
  epoch; a destroyed bot, with no `bot_owners` row, keeps none) and never the referenced one, and logs a `snapshot_gc` metric line per run.
- **Restore.** Each acquire rebuilds the file from the latest snapshot (checked against its sha256) and the records
  after it (gap-free, each continuing a sha256 hash chain), in a temporary file swapped in at the end.
- **SQLite runs off the main thread.** Each bot's local database lives on one of the node's SQLite worker threads
  (`SqliteWorkers`, default `min(cores, 8)` and at least 2), pinned at open to the one with the fewest bots; its
  statements, commits, restores, snapshots (`VACUUM INTO`, gzip) and exports all run there. The main thread keeps
  ownership, the Postgres log, object storage and the Discord gateway, so a statement running to its deadline never
  delays timers there or bots on other workers (`tests/storage-workers.test.ts`). Each SQL call costs one message hop
  to the worker and back (tens of microseconds). A worker that dies fails only the open events of its bots; their next
  events restore from the log.
- **Database steps** (`manifest.migrations`, `sharedMigrations`) run once each, in order: each database records the
  ones it ran (`LocalDb.migrate`, src/storage/local-db.ts), and every event fails once a version drops or changes one.
  So saving, checking, releasing and rolling back refuse a version whose lists don't start with the live version's,
  exactly and in order (src/app/migration-steps.ts); previews don't. While the live version's latest events all fail on
  its own steps (they aren't what the databases hold), it keeps only the steps the live version shares with the newest
  version that ran, so the fix isn't refused. For a bot
  already broken this way, the team's repair puts the dropped steps back as a new version (`scripts/ops.ts repair
  migrations`, src/app/migration-repair.ts), taking them only from versions that were live.
- **Limits** are enforced in SQLite itself: the size cap through `max_page_count`, the statement deadline and the
  authorizer through `native/sqlite-guard` (Node 22's node:sqlite exposes neither a progress handler nor an authorizer).

Known gaps:

- An event or preview already in flight when its bot is destroyed may open the store again afterwards, leaving a
  fresh, nearly empty store behind; nothing deletes it until the bot is destroyed again.
- Bots pinned to the same shared worker share it: one's statement running to its 1 s deadline delays the others' SQL
  there for that long. A bot that does so 3 times in 10 minutes moves, at its next event, to a worker of its own
  (restored there from the log), logging a `bot_isolated` metric line; there are at most 2 such workers, and with none
  free it stays (a `bot_isolation_full` line). A dedicated worker stops when its bot leaves the node; bots never move
  back to a shared one.
- A dead node's bots wait for its heartbeat to expire: there is no probing of late peers.
- Every acquire restores fully; the local file of an earlier ownership is not reused.
