import { test } from "node:test";
import assert from "node:assert/strict";
import { testDatabase } from "./storage-helpers.ts";
import { STORAGE_TOTALS_SQL } from "../src/ops/storage-totals.ts";
import { dashboardBots } from "../src/ops/queries.ts";
import { botStorage } from "../src/ops/watcher.ts";

test("ops storage totals scan all stores once, then join live bots (36 servers each)", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id,name) values ('owner','owner')");
  await db.query("insert into app_bots (bot,owner) select 'bot-' || n, 'owner' from generate_series(1,1000) n");
  await db.query(`insert into bot_snapshots (bot,seq,key,sha256,hash,bytes)
    select 'bot-' || b || case when g = 0 then '' else '--g' || g end,1,'key','hash','\\x00',16*1024*1024
    from generate_series(1,1000) b cross join generate_series(0,36) g`);
  await db.query(`insert into bot_snapshots (bot,seq,key,sha256,hash,bytes)
    values ('bot-1--preview-1--g1',1,'key','hash','\\x00',396*1024*1024)`);
  await db.query("analyze app_bots; analyze bot_snapshots");
  const dashboard = await dashboardBots(db, []);
  assert.equal(dashboard.length,1000);
  assert.ok(dashboard.every(bot => bot.database_mb === 592));
  const findings = await botStorage(db);
  assert.equal(findings.length,1000);
  assert.ok(findings.every(finding => finding.detail?.bytes === 592 * 1024 * 1024));
  const queries: string[] = [];
  const observe = { query: (sql: string, params?: unknown[]) => { queries.push(sql); return db.query(sql, params); } };
  await dashboardBots(observe as never, []);
  await botStorage(observe as never);
  for (const sql of queries) {
    const { rows } = await db.query(`explain (analyze, format json) ${sql}`, [sql.includes('where s.bytes >= $1') ? 320*1024*1024 : []]);
    const plan = rows[0]['QUERY PLAN'][0].Plan;
    const scans: any[] = [];
    const walk = (node: any) => { if (node['Relation Name'] === 'bot_snapshots') scans.push(node); for (const child of node.Plans ?? []) walk(child); };
    walk(plan);
    assert.equal(scans.length,1, 'each ops query scans snapshots once');
    assert.equal(scans[0]['Actual Loops'],1, 'snapshot scan is independent of live-bot count');
    assert.ok(scans[0]['Actual Rows'] >= 37000);
  }
  const { rows } = await db.query(`${STORAGE_TOTALS_SQL} order by bot`);
  assert.equal(rows.length,1001, 'previews aggregate separately');
});
