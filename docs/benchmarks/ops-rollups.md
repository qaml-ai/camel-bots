# Ops dashboard event rollups

The default Growth page sends eight analytical tools and `health` together. `scripts/bench-ops-dashboard.ts`
reproduces all nine concurrently, including the default 168-hour event chart. It uses a disposable local schema, applies the migrations, creates the fixture,
and compares commit `b7e144ea` with the current queries. No request cache is involved.

## Fixture and measurement

Postgres 16 in Docker, limited to two CPUs; Node 22 on the host. 1,387 bots, 1,122 accounts, 1.50M events over
60 days, 1.30M in the most recent seven UTC days. The last four completed days have 187k, 197k, 291k and 317k
rows. Today's count is proportional to the elapsed UTC day at that latest rate. Eight busy bots produce 80% of
rows; the remainder is spread across the other bots. Events include heard messages, visible use, quiet work,
failures, AI and untracked events, repeated Discord people, and schedules without people. Builder and retention
history spans 60 days. The 10x run multiplies events, keeping bots and accounts fixed.

Four concurrent rounds per variant; discard the first for the warm median. Times include pool wait, SQL,
transfer, and row mapping on the local connection. Serialized response sizes are recorded separately. Production
network transfer, RDS burst credits and concurrent production writes are not modeled. Large responses are unchanged.
The large fixture also compares complete mapped responses against the original queries at one transaction clock,
canonicalizing rows with tied sort keys. Smaller parity tests independently compare raw SQL outputs.
The 10x run measures performance; set `BENCH_PARITY=1` to repeat the much slower raw comparisons there too.

```sh
docker run -d --name camel-ops-rollup-pg --cpus=2 \
  -e POSTGRES_PASSWORD=test -p 127.0.0.1:56432:5432 postgres:16-alpine
TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:56432/postgres BENCH_ROLLUP=1 \
  node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/bench-ops-dashboard.ts
TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:56432/postgres BENCH_ROLLUP=1 BENCH_SCALE=10 BENCH_AFTER_ONLY=1 BENCH_PARITY=0 \
  node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/bench-ops-dashboard.ts
```

## Results (2026-10-24 UTC)

Milliseconds, all nine requests concurrent; medians of rounds 1-3. Round 0 is kept in the raw files.

| Tool | Before, 1.5M events | After, 1.5M | After, 15M |
|---|---:|---:|---:|
| bots | 5,014 | 139 | 473 |
| users | 3,269 | 309 | 607 |
| daily | 3,337 | 229 | 749 |
| events_day | 2,997 | 32 | 140 |
| actives | 1,140 | 264 | 344 |
| bot_cohorts | 640 | 144 | 154 |
| signups | 4 | 3 | 4 |
| cohorts | 17 | 16 | 14 |
| health | 6 | 5 | 5 |

Every after-request was below one second, including cold round 0 (slowest: 338 ms at 1x,
856 ms at 10x). The live overlay still held 1,023 events at 1x and 10,810 at 10x.
The benchmark filled all 60 days in one call for measurement; production limits each round to seven days.
Full backfill plus benchmark setup took 7.5 s / 35.8 s;
the largest single-day transaction was 0.82 s / 5.16 s.
The elapsed setup includes the harness's final ANALYZE (removed from the script because the worker already
maintains its aggregate statistics); the per-day timers do not. Event inserts continue during these read-only
raw scans; bot deletion can wait for one day transaction's advisory lock.

At 10x the tables held 133,393 counter rows, 820,883 hourly rows and
874,218 exact person rows, versus 15,000,000 raw events.

The 1.5M-row fixture passed full-response parity for all six changed tools against `b7e144ea`.
The 30 targeted tests and the API deletion test passed, as did `npx tsc --noEmit -p .`. The tests cover no
coverage, partial backfill, repeated rounds, failure rollback, UTC boundaries, the live tail, repeated people,
team membership changes, orphan events, deletion on a current node and cleanup after an older node's deletion.

Raw rounds: [1x](ops-rollups-1x.jsonl), [10x](ops-rollups-10x.jsonl).

## Deployment and backfill

Migration 129 creates only empty aggregate tables and their indexes. It does not scan, alter, index, or add a
trigger to `bot_events`. `bot_events_at` already exists from migration 035. No blocking index build on the 1.5M-row
table is needed. Recheck the next migration number against origin/main before merging.

The existing lease-holder watcher invokes `rollUpEventDays` after `rollUpBots` in the same background round.
It processes at most seven days per round, newest first, one transaction per day. Today and yesterday refresh
on subsequent rounds; the remaining capacity fills older missing days. Coverage records commit with the counts,
so a crash resumes with the next missing day. Until coverage exists, readers fall back to that day's indexed raw
range. This means deploying the migration alone does not make the page faster; the watcher must fill recent days.
`bot_rollup` logs include `eventDays` and `eventMaxDayMs` during backfill. Counts are upserted only when they
change; refreshing yesterday does not rewrite all its rows. After each batch, the worker vacuums/analyzes only
the aggregate tables so their statistics and covering index stay usable. This runs outside the day transactions
and does not block event inserts or aggregate reads/writes.

A covered day holds counts by bot, kind and usage class; hourly counts preserve the first partial day of a rolling
seven-day window. Exact `(day, bot, user_id)` rows store the person's last visible event time, allowing distinct
people across days and bots without adding daily distinct totals. People expire with the raw event member retention
(90 days). Owners and team membership are joined at read time.

The current day is covered up to a timestamp five minutes behind the rollup's clock. Readers overlay everything
from that timestamp, normally five to ten minutes. Yesterday is refreshed for late commits, using the same
five-minute in-flight allowance as the existing bot-days job. Each raw overlay uses `bot_events_at`. Completed days
are never scanned by a request after backfill, except the first partial **hour** at the rolling seven-day boundary.
Since migration 130, hour-by-hour chart requests use kind-hour counters, with raw reads for the first partial hour, uncovered days and the live tail. Daily distinct people use the
new `(day, user_id, bot) INCLUDE (last_at)` primary key, one day at a time. Window-wide distinct people group
the exact pairs first, avoiding a sort of all repeated person records. Neither adds an index to the raw table.

The worker takes an advisory lock shared with bot deletion and the original bot-days rollup. Raw event inserts
are not blocked: the raw table has only a read lock. Deleting a bot may wait for the current day's aggregation,
then deletes its raw events and all derived counts in one transaction. An interrupted aggregation rolls back both
coverage and counts. The anonymized `bot_days` and `bot_lifetimes` retention semantics remain separate.

At fixed bot/kind/usage dimensions, counters do not grow with event count. Exact people rows grow with distinct
people, and the live tail grows with the event rate or watcher lag. A stopped watcher therefore increases request
work; this is maintained data, not a TTL cache. The 10x test measures that remaining live-tail cost directly.

## Hourly follow-up (2026-10-24 UTC)

Migration 130 adds `ops_event_kind_hours` keyed by day, hour, bot, kind and usage, and
`ops_event_kind_days` for its coverage. It creates only empty tables and indexes; it does not alter or
scan existing tables. The separate watermark starts empty even when migration 129's days are covered.
The watcher refills those days newest first, under the existing seven-day batch limit, and commits both
watermarks with their aggregates. During refill hourly reads fall back to raw events for missing days.
The original `ops_event_hours` stays in place for rolling-seven-day counts. Owners and team membership
are still joined at read time; deletion removes both hourly tables' rows under the existing advisory lock.

Hourly reads use maintained counts after the first hour's boundary, raw events for that first partial
hour, and raw events after the hourly coverage watermark (equal to `ops_event_days.through` when the
current worker refreshes it). The separate watermark also keeps reads correct if an older worker updates
only the original daily coverage during deployment.

The same 1.50M-event fixture, Node 22 and Postgres 16 limited to two CPUs, with all nine requests concurrent:

| Default event chart | Round 0 | Round 1 | Round 2 | Round 3 | Warm median |
|---|---:|---:|---:|---:|---:|
| 168 hours, milliseconds | 293 | 265 | 261 | 281 | 265 |

All four hourly rounds are below 500 ms. The fixture had 1,031 live-tail events and 271,786 kind-hour
rows. Full backfill took 8.87 s; the longest day took 1.196 s. Full mapped responses matched the original
raw queries, including both hourly and daily event charts. The 45 targeted tests passed (rollup and query
parity, ops, event recording, retention, and the real API deletion test), as did `npx tsc --noEmit -p .`.
The hourly parity cases include 1, 24, 168 and 2,000 hours, UTC boundaries, partial today, no coverage,
partial refill over pre-existing daily coverage, changed team ownership, orphan events and deleted bots.

Raw rounds: [hourly 1x](ops-rollups-hourly-1x.jsonl). These local timings do not include production network
latency or concurrent production writes. The older results above used the daily chart; the harness now
uses the dashboard's default hourly chart. No 10x hourly measurement was made in this follow-up.
