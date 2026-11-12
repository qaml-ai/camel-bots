import { test } from "node:test";
import assert from "node:assert/strict";
import { rollUpEventDays, deleteBotEventHistory } from "../src/ops/event-rollup.ts";
import { MEMBER_RETENTION_DAYS } from "../src/ops/events.ts";
import { lastTenth, testDatabase } from "./storage-helpers.ts";

test("event backfill resumes newest first, rolls back a failed day, refreshes yesterday, and retains no old people", async () => {
  // The database's clock stands at one moment, the last tenth of a second of a day, for the rows, every rollup and the
  // checks. Running, it put a run that started at 23:59:59.8 UTC across midnight.
  const now = lastTenth();
  const { pool } = await testDatabase({ now });
  const db = pool();
  await db.query(`
    insert into bot_events(bot,version,kind,ok,wall_ms,node,at,user_id)
    select 'orphan',1,'command',true,1,'test',date_trunc('day',now(),'UTC')-d*interval '24 hours','person'
    from generate_series(0,95) d;
  `);
  assert.equal((await rollUpEventDays(db, { maxDays: 3 })).refreshed, 3);
  const count = async (table: string) => Number((await db.query(`select count(*) as n from ${table}`)).rows[0].n);
  const beforeHours = await db.query('select * from ops_event_kind_days order by day');
  const before = await db.query('select * from ops_event_days order by day');
  assert.equal(before.rows.length, 3);
  assert.ok(before.rows[0].day > new Date(now.getTime()-4*86400_000));
  // Failure after coverage replacement must leave the old coverage AND old counts intact.
  await db.query(`create function reject_counts() returns trigger language plpgsql as $$ begin raise exception 'test failure'; end $$;
    create trigger reject_counts before insert on ops_event_counts for each statement execute function reject_counts()`);
  await assert.rejects(rollUpEventDays(db), /test failure/);
  assert.deepEqual((await db.query('select * from ops_event_days order by day')).rows, before.rows);
  assert.deepEqual((await db.query('select * from ops_event_kind_days order by day')).rows, beforeHours.rows);
  assert.equal(await count('ops_event_kind_hours'), 3);
  assert.equal(await count('ops_event_counts'), 3);
  await db.query('drop trigger reject_counts on ops_event_counts');
  await rollUpEventDays(db, { maxDays: 100 });
  assert.equal(await count('ops_event_days'), 96, 'today too: it starts being rolled up five minutes after UTC midnight');
  const expected = (await db.query(`select count(*)::int as events,
    count(*) filter (where (at at time zone 'utc')::date >= (now() at time zone 'utc')::date - ${MEMBER_RETENTION_DAYS})::int as people from bot_events
    where at < (select max(through) from ops_event_days)`)).rows[0];
  assert.equal(await count('ops_event_counts'), expected.events);
  assert.equal(await count('ops_event_people'), expected.people);
  await db.query(`insert into bot_events(bot,version,kind,ok,wall_ms,node,at,user_id)
    values ('orphan',1,'command',true,1,'test',date_trunc('day',now(),'UTC')-interval '12 hours','other')`);
  await rollUpEventDays(db);
  assert.equal(await count('ops_event_people'), expected.people + 1, 'yesterday is refreshed for late commits');
  const stop = new AbortController(); stop.abort();
  assert.equal((await rollUpEventDays(db, { signal: stop.signal })).refreshed, 0);
  await deleteBotEventHistory(db, 'orphan');
  for (const table of ['bot_events','ops_event_counts','ops_event_hours','ops_event_people','ops_event_kind_hours']) assert.equal(await count(table), 0, table);
});
