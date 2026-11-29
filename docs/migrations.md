# Postgres migrations

Make a migration from the repository root:

```sh
npm run migration:new -- add_bot_labels
```

This creates an empty `migrations/YYYYMMDDHHMM_add_bot_labels.sql`, stamped with the current UTC minute; write the
SQL in it. Names are lowercase letters, digits and underscores. The helper never overwrites a file: the same name in
the same minute is an error. Don't add numbered files, and never rename or edit a migration once it is merged.

## How they run

In production, the Deploy workflow runs pending migrations (`npm run migrate`, scripts/migrate.ts) before any wrangler
deploy; the Workers never run them themselves. Ship a migration with the code that needs it. Old code must still work
after the migration, since it keeps serving until the new code is live.

When the local Node process starts, `migrate` in `src/db.ts` takes a per-schema advisory lock and, in one transaction, runs every
file not yet in `schema_migrations` in this order:

1. The numbered files `001_…` to `147_…`, by number (then name, for the numbers used twice).
2. The timestamped files, by timestamp (then name).

`schema_migrations` records each file by its full name, as it always has, so databases that already ran the
numbered files run only the new ones, and nothing runs twice. A file whose name fits neither pattern stops startup
rather than being skipped.

A migration runs if its name is missing from `schema_migrations`, not if its timestamp is later than the last one
run, so one that merges after a newer one has already run still runs. Merge order can differ from timestamp order:
a migration must not depend on another branch's unmerged migration. Since each runs inside the transaction,
`CREATE INDEX CONCURRENTLY` can't be used.

A migration that alters a busy table can set `set local lock_timeout` (the ownership-transfer one uses five seconds) so
it fails fast instead of queueing behind long transactions. An index build inside the transaction blocks writes to that
table until commit; for a large table, build the same index `concurrently if not exists` outside the migration first.
