import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as Q from "../src/ops/queries.ts";
import type { Db } from "../src/db.ts";
import { testDatabase } from "./storage-helpers.ts";

test("dashboard queries preserve the original rows, including UTC boundaries, missing owners and duplicate people", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query(`
    insert into users(id,name,created_at) values ('person','Person',now()-interval '60 days'), ('team','Team',now()), ('pw_internal','Internal',now()), ('empty','No bots',now());
    insert into app_bots(bot,owner) values ('a','person'),('b','person'),('c','team'),('d','pw_internal'),('empty','empty');
    insert into bot_versions(bot,version,script,manifest,created_at) select bot,1,'','{}',now()-interval '55 days' from app_bots;
    insert into bot_releases(bot,version) select bot,1 from app_bots where bot <> 'empty';
    insert into bot_events(bot,version,kind,ok,wall_ms,node,at,acted,worked,user_id)
    select (array['a','b','c','d','orphan'])[1+i%5],1,
      (array['command','message','interaction','reaction','schedule','agent','tool'])[1+i%7],i%11<>0,1,'test',
      (now() at time zone 'utc')::date::timestamp at time zone 'utc' - (i%61)*interval '1 day' + (i%3-1)*interval '1 second',
      case when i%4=0 then null else i%4=1 end,case when i%3=0 then null else i%3=1 end,
      (array['person','someone','someone',null])[1+i%4]
    from generate_series(1,1600) i;
    -- Highest event id deliberately has an older timestamp: last_event is by id, not max(at).
    insert into bot_events(bot,version,kind,ok,wall_ms,node,at) values ('a',1,'message',true,1,'test',now()-interval '80 days');
    insert into builder_daily(owner,day,source,messages) select id,(now() at time zone 'utc')::date-d,src,1+d%5
      from users cross join generate_series(0,60) d cross join (values ('web'),('mcp')) s(src);
    insert into user_days(owner,day) select distinct owner,day from builder_daily;
    insert into bot_days(bot,owner,day) select bot,owner,(now() at time zone 'utc')::date-d from app_bots cross join generate_series(0,59) d;
    insert into bot_days(bot,owner,day) values ('deleted',null,(now() at time zone 'utc')::date-3);
    insert into bot_lifetimes(bot,owner,created_at,first_live_at) select bot,owner,created_at,now()-interval '55 days' from app_bots;
    insert into bot_lifetimes(bot,owner,created_at,first_live_at,deleted_at) values ('deleted',null,now()-interval '20 days',now()-interval '15 days',now());
  `);
  const client = await db.connect();
  try {
    await client.query("begin isolation level repeatable read");
    await client.query("set local timezone = 'America/Chicago'");
    const cases = [
      ["dashboardBots", [["team"]]], ["dashboardUsers", [["team"]]],
      ["daily", [["team"], 90]], ["daily", [["team"], 1]], ["daily", [[], 365]],
      ["eventsHourly", [["team"], "day", 90]], ["eventsHourly", [[], "hour", 24]],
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
});
