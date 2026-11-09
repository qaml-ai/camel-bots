import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, Schedules } from "../src/app/index.ts";
import { bundleBot, V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

test("server stores, shared fallback, previews, append-only migrations and legacy data", { timeout: 120_000 }, async () => {
  const rest = await new FakeRest().start();
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 2 });
  const node = await createNode({ node: "server-test", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test",
    pool: v8, discord: { token: "fake", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false } });
  after(async () => { await node.crash(); v8.close(); await rest.stop(); });
  const source = (storage: string, migrations = ['create table items (id integer primary key, value text)']) => `
    export const manifest = ${JSON.stringify({ storage, migrations, sharedMigrations: ['create table items (id integer primary key, value text)'] })};
    export default { async message(e,ctx) {
      await ctx.sql.exec('insert into items (value) values (?)', e.message.content);
      await ctx.kv.set('local', e.message.content);
      await ctx.shared.kv.set('shared', e.message.content);
      if (e.message.content === 'A') await ctx.schedule.every('from-A', 60000);
      ctx.log(JSON.stringify({local:await ctx.kv.get('local'), shared:await ctx.shared.kv.get('shared')}));
    }, async schedule(e,ctx) { await ctx.kv.set('alarm-guild', e.guild); }};`;
  const release = async (code: string) => {
    const bundled = await bundleBot({ 'bot.ts': code }, 'bot.ts', { pool: v8 });
    await node.release('scoped', (await node.versions.create('scoped', bundled.script, bundled.manifest)).version);
    return bundled;
  };
  await node.directory.upsertBot({ id: 'scoped', name: 'scoped', description: 'test' });
  const guildA = '100000000000000001', guildB = '100000000000000002';
  await node.directory.bind('scoped', guildA, ['200000000000000001']);
  await node.directory.bind('scoped', guildB, ['200000000000000002']);
  const event = (guild: string | null, content: string): MessageEvent => ({kind:'message',bot:'scoped',guild,channel: '200000000000000001',user:{id:'300000000000000001',name:'test'},at:Date.now(),message:{id:snowflake(),content,mentionsBot:true}});
  const send = async (guild: string | null, content: string) => { const result = await node.dispatcher.dispatch(event(guild,content)); assert.ok(result.ran && result.outcome.ok, JSON.stringify(result)); };
  const rows = async (store: string, sql = 'select value from items') => (await node.dispatcher.previewQuery({store,sql})).rows;
  await release(source('bot'));
  await send(guildA, 'old');
  const code = await release(source('server'));
  await send(guildA, 'A'); await send(guildB, 'B'); await send(null, 'DM');
  assert.deepEqual(await rows('scoped--g'+guildA), [['A']]);
  assert.deepEqual(await rows('scoped--g'+guildB), [['B']]);
  await node.db.query("update bot_schedules set next_at=now()-interval '1 second' where bot='scoped'");
  const [scheduled] = await new Schedules(node.db).claimDue();
  assert.equal(scheduled.guild, guildA);
  const ranSchedule = await node.dispatcher.dispatch(scheduled);
  assert.ok(ranSchedule.ran && ranSchedule.outcome.ok, JSON.stringify(ranSchedule));
  assert.deepEqual(await rows('scoped--g'+guildA, "select value from kv where key='alarm-guild'"), [[JSON.stringify(guildA)]]);
  assert.deepEqual(await rows('scoped'), [['old'], ['DM']]);
  assert.deepEqual(await rows('scoped', "select value from kv where key='shared'"), [['"DM"']]);
  const preview = await node.dispatcher.preview({bot:'scoped',store:'scoped--preview-1',script:code.script,manifest:code.manifest,event:event(guildA,'preview')});
  assert.equal(preview.outcome.ok,true,JSON.stringify(preview));
  assert.deepEqual(await rows('scoped--preview-1--g'+guildA), [['preview']]);
  assert.deepEqual(await rows('scoped--g'+guildA), [['A']]);
  await release(source('server',['create table items (id integer primary key, value text)', 'alter table items add column extra text']));
  await send(guildA, 'A2');
  await send('100000000000000003', 'C');
  assert.equal((await rows('scoped--g'+guildA,'select * from _camel_migrations')).length,2);
  const sharedBroken = source('server',['create table items (id integer primary key, value text)', 'alter table items add column extra text']).replace('sharedMigrations":["create table items (id integer primary key, value text)"]', 'sharedMigrations":["create table items (id integer primary key, value text)","invalid SQL"]');
  await release(sharedBroken);
  const failedShared = await node.dispatcher.dispatch(event(guildA,'never-shared'));
  assert.ok(failedShared.ran && !failedShared.outcome.ok && failedShared.outcome.error?.includes('shared'), JSON.stringify(failedShared));
  await release(source('server',['create table items (id integer primary key, value text)', 'alter table items add column extra text', 'invalid SQL']));
  const failed = await node.dispatcher.dispatch(event(guildA,'never'));
  assert.ok(failed.ran && !failed.outcome.ok && failed.outcome.error?.includes('migration'),JSON.stringify(failed));
  assert.deepEqual(await rows('scoped--g'+guildA,'select value from items'),[['A'],['A2']]);
  const recorded = await node.db.query("select error from bot_events where bot='scoped' and not ok order by at desc limit 1");
  assert.match(recorded.rows[0].error,/migration/);
});
