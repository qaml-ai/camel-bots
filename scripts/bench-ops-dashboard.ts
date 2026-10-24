/** Local only. A disposable schema; never use a production URL. See docs/benchmarks/ops-rollups.md. */
import pg from 'pg';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { migrate, type Db } from '../src/db.ts';
import * as current from '../src/ops/queries.ts';

const url = process.env.TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname)) throw new Error('Set a local TEST_DATABASE_URL');
const existingSchema = process.env.BENCH_SCHEMA;
if (existingSchema && !/^bench_ops_[0-9a-f]+$/.test(existingSchema)) throw new Error('Not a benchmark schema');
const schema = existingSchema ?? `bench_ops_${randomBytes(5).toString('hex')}`;
const admin = new pg.Pool({ connectionString: url });
if (!existingSchema) await admin.query(`create schema ${schema}`);
const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 10 });
const baselinePath = new URL(`../src/ops/.bench-baseline-${process.pid}.ts`, import.meta.url);
try {
  if (!existingSchema) {
    await migrate(db);
    const scale = Number(process.env.BENCH_SCALE ?? 1);
    await db.query(`
      insert into users(id,name,created_at) select 'u'||i,'Person '||i,now() - (i%60)*interval '1 day' from generate_series(0,1121) i;
      insert into app_bots(bot,owner,created_at) select 'b'||i,'u'||(i%1122),now()-(i%60)*interval '1 day' from generate_series(0,1386) i;
      insert into discord_bots(bot,name) select bot,'Bot '||bot from app_bots;
      insert into bot_versions(bot,version,script,manifest,created_at) select bot,1,'','{}',created_at from app_bots;
      insert into bot_releases(bot,version) select bot,1 from app_bots;
      insert into builder_daily(owner,day,source,messages) select id,(now() at time zone 'utc')::date-d,'web',1+d%5 from users cross join generate_series(0,59) d where d%3=0;
      insert into user_days(owner,day) select owner,day from builder_daily;
      insert into bot_days(bot,owner,day) select bot,owner,(now() at time zone 'utc')::date-d from app_bots cross join generate_series(0,59) d;
      insert into bot_lifetimes(bot,owner,created_at,first_live_at) select bot,owner,created_at,created_at from app_bots;
    `);
    const today = (await db.query("select round(317000 * extract(epoch from now()-date_trunc('day',now(),'UTC')) / 86400)::int as n")).rows[0].n as number;
    const recent = [today,317000,291000,197000,187000,Math.max(0,Math.min(160000,308000-today)),Math.max(0,148000-today)];
    const began = performance.now();
    for (let day = 59; day >= 0; day--) {
      const n = Math.round((day < 7 ? recent[day] : day===59 ? 3804 : 3773) * scale);
      await db.query(`insert into bot_events(bot,version,kind,ok,wall_ms,node,at,acted,worked,user_id,user_name,name,channel)
        select 'b'||case when i%10<8 then i%10 else 10+(i*97)%1377 end,1,
          case when i%10<7 then 'message' else (array['command','schedule','agent'])[i%3+1] end,
          i%101<>0,10,'fixture',date_trunc('day',now(),'UTC')-$1::int*interval '24 hours' +
            (i::float8/$2)*case when $1=0 then now()-date_trunc('day',now(),'UTC') else interval '24 hours' end,
          case when i%31=0 then null else i%7=0 end,i%11=0,
          case when i%10=8 then null else 'p'||(i*13%11000) end,'Discord person '||(i%11000),'event','channel-'||(i%300)
        from generate_series(1,$2::int) i`,[day,n]);
    }
    await db.query('analyze');
    console.log(JSON.stringify({schema, scale, recent, server_time: (await db.query('select now()')).rows[0].now, fixture_ms: Math.round(performance.now()-began), rows: (await db.query('select count(*) from bot_events')).rows[0].count}));
  }
  if (existingSchema) console.log(JSON.stringify({schema, reused: true, scale: Number(process.env.BENCH_SCALE ?? 1), rows: (await db.query('select count(*) from bot_events')).rows[0].count}));
  if (process.env.BENCH_RESET_ROLLUPS === '1') await db.query('truncate ops_event_days cascade');
  writeFileSync(baselinePath, execFileSync('git',['show','b7e144ea:src/ops/queries.ts']));
  const baseline = await import(baselinePath.href);
  const tools = (q: typeof current) => [
    ['bots',()=>q.dashboardBots(db,['u1'])], ['users',()=>q.dashboardUsers(db,['u1'])],
    ['daily',()=>q.daily(db,['u1'],90)], ['events_hour',()=>q.eventsHourly(db,['u1'],'hour',168)],
    ['signups',()=>q.signupsDaily(db,['u1'],30)], ['cohorts',()=>q.cohorts(db,['u1'],12)],
    ['actives',()=>q.actives(db,['u1'],90)], ['bot_cohorts',()=>q.botCohorts(db,['u1'],12)],
    ['health',()=>q.health(db)],
  ] as const;
  const run = async (label: string, q: typeof current) => {
    for(let trial=0;trial<4;trial++) {
      const results=await Promise.all(tools(q).map(async ([tool,fn])=>{ const start=performance.now(); const rows=await fn(); return {tool,ms:Math.round(performance.now()-start),bytes:Buffer.byteLength(JSON.stringify(rows))}; }));
      console.log(JSON.stringify({label,trial,results}));
    }
  };
  if (process.env.BENCH_AFTER_ONLY !== '1') await run('before',baseline);
  if(process.env.BENCH_ROLLUP==='1') {
    const {rollUpEventDays}=await import('../src/ops/event-rollup.ts');
    const start=performance.now();
    const backfill = await rollUpEventDays(db,{maxDays:100});
    console.log(JSON.stringify({rollup_ms:Math.round(performance.now()-start), backfill, raw_tail: (await db.query("select count(*)::int as n from bot_events where at >= coalesce((select through from ops_event_days where day=(now() at time zone 'UTC')::date), date_trunc('day',now(),'UTC'))")).rows[0].n, sizes: await Promise.all(['days','counts','hours','people','kind_hours'].map(async name=>({name, rows:(await db.query(`select count(*) from ops_event_${name}`)).rows[0].count})))}));
    await run('after',current);
    // Fixed transaction clock/snapshot: the entire mapped response must match on the large fixture too.
    if (process.env.BENCH_PARITY !== '0') {
      const client = await db.connect();
      try {
        await client.query('begin isolation level repeatable read read only');
        const compareDb = { query: client.query.bind(client) } as unknown as Db;
        for (const [name, args] of [
          ['dashboardBots',[['u1']]], ['dashboardUsers',[['u1']]], ['daily',[['u1'],90]],
          ['eventsHourly',[['u1'],'day',30]], ['eventsHourly',[['u1'],'hour',168]], ['actives',[['u1'],90]], ['botCohorts',[['u1'],12]],
        ] as const) {
          // created_at ties have no promised order. Compare full rows in a canonical order.
          const canonical = (rows: unknown[]) => rows.map(row=>JSON.stringify(row)).sort();
          assert.deepEqual(canonical(await (current[name] as Function)(compareDb,...args)), canonical(await baseline[name](compareDb,...args)), name);
        }
        console.log(JSON.stringify({parity:'all six changed tools including hourly and daily events, complete mapped responses'}));
      } finally { await client.query('rollback'); client.release(); }
    }
  }

} finally {
  try { unlinkSync(baselinePath); } catch {}
  await db.end(); if (process.env.BENCH_KEEP !== '1') await admin.query(`drop schema ${schema} cascade`); await admin.end();
}
