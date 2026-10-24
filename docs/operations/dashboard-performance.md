# Ops dashboard query timings

Measured locally on 2026-10-23 with PostgreSQL 16.15, default `work_mem = 4MB`, JIT on, and two parallel workers per gather. No production access or deployment. These are SQL execution times, not a claim about production HTTP latency.

The isolated `ops_fast_bench` schema contains 2,000,000 bot events over 60 days, 5,000 bots, 3,000 accounts, 180,000 builder days, 180,000 user days, 295,000 bot days, and 200,000 sampled payloads. Events include failures, all usage classes, null people, and repeated people across bots. The payload table is populated but none of these six tools reads it. This synthetic distribution reproduces the users delay; it does not reproduce the production bots delay.

Each number is the median of three `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` executions, run sequentially. Before uses the original queries and indexes; after uses the rewrites and migration 129. Each pair's complete rows also compared equal in one repeatable-read transaction. The chart queries use 90 days; bot cohorts uses 13 weeks.

| Tool | Before | After | Cause and change |
| --- | ---: | ---: | --- |
| bots | 440 ms | 410 ms | Seven-day distinct counts and event heap reads. The covering time index avoids heap reads for that range; latest-event lookups retain the existing `(bot, id)` index. |
| users | 6,793 ms | 329 ms | Five correlated sums repeatedly scan the materialized week for every account. Aggregate bot totals once per owner, including live bots and the latest event. |
| daily | 1,693 ms | 1,317 ms | Per-day grouping and repeated classification; the timestamp series estimates 1,000 days and triggers expensive JIT optimization. Use an integer day series, classify once, and read the covering index. |
| events_hourly | 972 ms | 808 ms | Every usage counter repeats the classifier. Group by usage once, then sum the small result. At this range, reading all 60 days still chooses a sequential scan. |
| actives | 810 ms | 673 ms | Distinct activity days are materialized and sorted again for windows. Share one ordered stream between first-day and gap calculations; use the covering index for the live overlay. |
| bot_cohorts | 477 ms | 466 ms | Existing day rollups already bound the work; only today's/yesterday's live overlay reads events. That overlay uses the covering index. SQL unchanged. |

The daily target is not fully met: the final trials were 1,337 / 1,317 / 1,309 ms. Direct distinct counts, separate person/bot aggregates, a whole-range grouping, and split day ranges were slower on this fixture and were discarded. No TTL cache, memo cache, or new maintained rollup was added. Production timing still needs checking with the new `ops_tool` request logs.

## Index (not shipped)

The covering index below was measured but left out: built inside the migration transaction it would block writes to `bot_events` for the whole build. Prebuild it concurrently by hand only if the `ops_tool` timings show `bots`, `daily` or `events_hourly` still slow.

### Notes from the measurement

`migrate()` wraps migrations in a transaction. It cannot use `CREATE INDEX CONCURRENTLY`. The ordinary build holds a SHARE lock on `bot_events` and blocks writes until completion. The five-second lock timeout limits waiting to acquire the lock, not build duration. The index was 102 MB on this fixture and adds storage and write overhead.

For a large production table, an operator can prebuild the exact index outside a transaction before deploying; the migration's `IF NOT EXISTS` then skips the blocking build:

```sql
CREATE INDEX CONCURRENTLY bot_events_ops_at
ON bot_events (at) INCLUDE (bot, kind, ok, acted, worked, user_id);
```

Verify `pg_index.indisvalid` and `indisready` and the index definition before deploying. An interrupted concurrent build may leave an invalid index, which must be repaired rather than skipped. The narrower existing indexes remain for other queries. Migration number 129 was free on `origin/main` when checked before committing; check again before merging.

## Validation

- Complete old/new SQL rows match on the volume fixture.
- `tests/ops-query-parity.test.ts` compares frozen original SQL with the rewritten queries on a smaller fixture, including UTC boundaries, missing owners, team/pw_ accounts, multiple sources, deleted bots, null people, and a highest-id event whose timestamp is older. It also covers hourly mode, 1/90/365-day ranges, and an empty team list.
- Existing ops tests and signup context/country tests: 127 passed. Eight server tests initially skipped without the explicit database environment variable, then all eight passed with it set.
- Seven API database retry tests passed, including a final 503 logged once after session retries.
- `npx tsc --noEmit -p .` passed.
- Route tests check one `ops_tool` timing line for read tokens and team sessions, and 400/401/403/404/503 failures, while preserving the existing read-token audit and secret redaction.

Uncommitted seed/benchmark code and full before/after plans are retained locally under `/tmp/ops-fast/` (`bench.mts`, `baseline/`, `final/`). The benchmark uses only the local test database on port 55432. Do not rerun `seed` against the already populated schema.
