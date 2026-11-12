import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rollUpBots } from "../src/ops/activity.ts";
import { deleteBotEventHistory, rollUpEventDays } from "../src/ops/event-rollup.ts";
import { MEMBER_RETENTION_DAYS } from "../src/ops/events.ts";
import * as Q from "../src/ops/queries.ts";
import type { Db } from "../src/db.ts";
import { testDatabase } from "./storage-helpers.ts";

test("dashboard queries preserve the original rows, including UTC boundaries, missing owners and duplicate people", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  // One moment for the rows, every rollup and the people checks below, read once from the database's clock (the
  // dashboard queries read their own, a little later, as a reader's would). Read again for each, the clock could put
  // the rows on one UTC day and a rollup or a check on the next.
  const now = (await db.query<{ now: Date }>("select now() as now")).rows[0].now;
  const NOW = `'${now.toISOString()}'::timestamptz`;
  await db.query(`
    insert into users(id,name,created_at) values ('person','Person',${NOW}-interval '60 days'), ('team','Team',${NOW}), ('pw_internal','Internal',${NOW}), ('empty','No bots',${NOW});
    insert into app_bots(bot,owner) values ('a','person'),('b','person'),('c','team'),('d','pw_internal'),('empty','empty');
    -- Unique sort keys: rows tied on created_at have no promised relative order.
    update users set created_at = created_at - ascii(id) * interval '1 second';
    update app_bots set created_at = created_at - ascii(bot) * interval '1 second';
    insert into bot_versions(bot,version,script,manifest,created_at) select bot,1,'','{}',${NOW}-interval '55 days' from app_bots;
    insert into bot_releases(bot,version) select bot,1 from app_bots where bot <> 'empty';
    insert into bot_events(bot,version,kind,ok,wall_ms,node,at,acted,worked,user_id)
    select (array['a','b','c','d','orphan'])[1+i%5],1,
      (array['command','message','interaction','reaction','schedule','agent','tool'])[1+i%7],i%11<>0,1,'test',
      (${NOW} at time zone 'utc')::date::timestamp at time zone 'utc' - (i%61)*interval '1 day' + (i%3-1)*interval '1 second',
      case when i%4=0 then null else i%4=1 end,case when i%3=0 then null else i%3=1 end,
      (array['person','someone','someone',null])[1+i%4]
    from generate_series(1,1600) i;
    -- The rolling window's first partial hour, both sides of its strict cutoff, repeated people across days/bots.
    insert into bot_events(bot,version,kind,ok,wall_ms,node,at,acted,worked,user_id)
    select bot,1,'command',true,1,'test',${NOW}-interval '7 days'+delta,null,null,person
    from (values ('a','person'),('a','same'),('b','same'),('orphan','same'),('c','same')) p(bot,person)
    cross join (values (interval '-1 second'),(interval '1 second'),(interval '30 minutes')) t(delta);
    -- Today includes rolled rows and a live tail, with events on either side of an hourly boundary.
    insert into bot_events(bot,version,kind,ok,wall_ms,node,at,acted,worked)
    select bot,1,kind,ok,1,'test',at,false,true
    from (values ('a','message',true),('c','command',true),('orphan','tool',false)) b(bot,kind,ok)
    cross join (values (${NOW}-interval '6 minutes'),(${NOW}-interval '1 minute'),
      (date_trunc('hour',${NOW},'UTC')-interval '1 second'),(date_trunc('hour',${NOW},'UTC'))) t(at);
    -- Highest event id deliberately has an older timestamp: last_event is by id, not max(at).
    insert into bot_events(bot,version,kind,ok,wall_ms,node,at) values ('a',1,'message',true,1,'test',${NOW}-interval '80 days');
    -- The day boundary is the UTC date and the member window is whole days: the last second of one day and the
    -- first second of the next are different days, and a day is kept or forgotten whole, from its first second.
    insert into bot_events(bot,version,kind,ok,wall_ms,node,at,acted,worked,user_id)
    select 'a',1,'command',true,1,'test',(d.day::timestamp at time zone 'utc') + d.shift,true,true,d.who
    from (values
      ((${NOW} at time zone 'utc')::date - 1, interval '23 hours 59 minutes 59 seconds', 'edge-yesterday-last'),
      ((${NOW} at time zone 'utc')::date, interval '0 seconds', 'edge-today-first'),
      ((${NOW} at time zone 'utc')::date - ${MEMBER_RETENTION_DAYS} - 1, interval '23 hours 59 minutes 59 seconds', 'edge-before-window'),
      ((${NOW} at time zone 'utc')::date - ${MEMBER_RETENTION_DAYS}, interval '0 seconds', 'edge-window-first'),
      ((${NOW} at time zone 'utc')::date - ${MEMBER_RETENTION_DAYS}, interval '23 hours 59 minutes 59 seconds', 'edge-window-last')
    ) d(day,shift,who);
    insert into builder_daily(owner,day,source,messages) select id,(${NOW} at time zone 'utc')::date-d,src,1+d%5
      from users cross join generate_series(0,60) d cross join (values ('web'),('mcp')) s(src);
    insert into user_days(owner,day) select distinct owner,day from builder_daily;
    insert into bot_days(bot,owner,day) select bot,owner,(${NOW} at time zone 'utc')::date-d from app_bots cross join generate_series(0,59) d;
    insert into bot_days(bot,owner,day) values ('deleted',null,(${NOW} at time zone 'utc')::date-3);
    insert into bot_lifetimes(bot,owner,created_at,first_live_at) select bot,owner,created_at,${NOW}-interval '55 days' from app_bots;
    insert into bot_lifetimes(bot,owner,created_at,first_live_at,deleted_at) values ('deleted',null,${NOW}-interval '20 days',${NOW}-interval '15 days',${NOW});
  `);
  const compare = async () => {
    const client = await db.connect();
    try {
      await client.query("begin isolation level repeatable read");
      await client.query("set local timezone = 'America/Chicago'");
      const cases = [
        ["dashboardBots", [["team"]]], ["dashboardUsers", [["team"]]],
        ["daily", [["team"], 90]], ["daily", [["team"], 1]], ["daily", [[], 365]],
        ["eventsHourly", [["team"], "day", 90]], ["eventsHourly", [[], "hour", 24]],
        ["eventsHourly", [["team"], "hour", 168]], ["eventsHourly", [["team"], "hour", 2000]],
        ["eventsHourly", [["team"], "hour", 1]],
        ["actives", [["team"], 90]], ["botCohorts", [["team"], 13]],
      ] as const;
      for (const [name, args] of cases) {
        // Compare the complete SQL rows, before mapping, so omitted columns cannot mask a regression.
        const capture = { query: async (sql: string, params: unknown[]) => {
          const result = await client.query(sql, params);
          let reference = readFileSync(new URL(`fixtures/ops-queries/${name}.sql`, import.meta.url), "utf8");
          if (name === "eventsHourly" && args[1] === "hour") {
            reference = reference.replace("date_trunc('day', e.at", "date_trunc('hour', e.at")
              .replace("date_trunc('day', now(), 'UTC') - make_interval(hours => 24 * ($2 - 1))", "now() - make_interval(hours => $2)");
          }
          assert.deepEqual(result.rows, (await client.query(reference, params)).rows, name);
          return result;
        } } as unknown as Db;
        await (Q[name] as (...args: any[]) => Promise<unknown>)(capture, ...args);
      }
    } finally { await client.query("rollback"); client.release(); }
  };
  await compare(); // No coverage: deployment still answers from raw.
  await rollUpEventDays(db, { maxDays: 3, now });
  await compare(); // Partial, resumable backfill.
  await rollUpEventDays(db, { maxDays: 100, now });
  await compare(); // Fully rolled up, including the live tail.
  // The rollup keeps people for whole UTC days, and the dashboard decides a day's people by the day (its UTC
  // midnight against now() - MEMBER_RETENTION_DAYS, read in the reader's session timezone: across a DST change
  // that can land an hour before midnight). So every day it can still show holds every person the raw events
  // have, from its first second, and a day before the window holds none. As of the moment the rollups ran, less
  // five minutes: the rollup leaves those for inserts still in flight (the dashboard reads them raw), and in the
  // first five minutes of a UTC day they are the end of yesterday (2026-11-11: run just after midnight, yesterday's
  // last second wasn't kept yet).
  const window = `((${NOW} at time zone 'utc')::date - ${MEMBER_RETENTION_DAYS})`;
  const keptPeople = await db.query(`select p.day::text as day, p.bot, p.user_id from ops_event_people p
    where p.day >= ${window}::date and p.day < (${NOW} at time zone 'utc')::date
    group by 1, 2, 3 order by 1, 2, 3`);
  const rawPeople = await db.query(`select (e.at at time zone 'utc')::date::text as day, e.bot, e.user_id from bot_events e
    where (e.at at time zone 'utc')::date >= ${window}::date and (e.at at time zone 'utc')::date < (${NOW} at time zone 'utc')::date
      and e.at < ${NOW} - interval '5 minutes' and ${Q.USAGE_SQL("e")} = 'used' and e.user_id is not null
    group by 1, 2, 3 order by 1, 2, 3`);
  assert.deepEqual(keptPeople.rows, rawPeople.rows, "every person of every day in the window");
  assert.equal((await db.query(`select count(*)::int as n from ops_event_people where day < ${window}::date`)).rows[0].n, 0, "no people before the window");
  // Migration 130 starts with daily coverage already populated, but no kind-hour coverage.
  await db.query('truncate ops_event_kind_days cascade');
  await compare();
  await rollUpEventDays(db, { maxDays: 3, now });
  await compare(); // Older daily coverage must not hide missing hourly coverage.
  await rollUpEventDays(db, { maxDays: 100, now });
  await compare();
  await rollUpEventDays(db, { maxDays: 100, now });
  await compare(); // Repeating a round does not double count.
  await db.query("update app_bots set owner='team' where bot='b'");
  await compare(); // Team membership is read now, not frozen into the rollup.
  await deleteBotEventHistory(db, 'a');
  await db.query("delete from app_bots where bot='a'");
  await compare(); // Counts disappear with raw history; anonymous bot_days still have separate semantics.
  await rollUpEventDays(db, { maxDays: 100, now });
  await compare();
  // Mixed-version deployment: an older node deleted raw events without knowing about these aggregates.
  await db.query("delete from bot_events where bot='b'");
  await db.query("delete from app_bots where bot='b'");
  await rollUpBots(db, { maxDays: 100, team: ['team'], now });
  await compare();
});
