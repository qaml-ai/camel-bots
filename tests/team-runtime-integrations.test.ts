import { test } from "node:test";
import assert from "node:assert/strict";
import { testDatabase } from "./storage-helpers.ts";
import { Teams } from "../src/app/teams.ts";
import { Webhooks } from "../src/app/webhooks.ts";
import { Feeds } from "../src/app/feeds.ts";

test("moving a live bot keeps webhook delivery and feed ownership scoped to its team", async () => {
  const db = (await testDatabase()).pool();
  await db.query("insert into users(id,name) values('u','Owner')");
  await db.query("insert into discord_bots(bot,name) values('b','shared')");
  await db.query("insert into app_bots(bot,owner) values('b','u')");
  await db.query("insert into bot_versions(bot,version,script,manifest) values('b',1,'','{}')");
  await db.query("insert into bot_releases(bot,version) values('b',1)");
  const teams = new Teams(db), team = await teams.create('u', 'Team');
  const hooks = new Webhooks(db, 'https://bots.example');
  const before = await hooks.create('b', 'existing');
  await teams.moveBot('u', 'b', team.id);
  assert.equal((await hooks.list('b'))[0]!.url, before.url);
  const after = await hooks.create('b', 'new');
  await hooks.sync('b', { webhooks: [{ name: 'existing' }, { name: 'new' }] }, db);
  let delivered = 0;
  const result = await hooks.receive(new Request(after.url, { method: 'POST', body: '{}' }), async () => () => { delivered++; });
  assert.equal(result.status, 202);
  assert.equal(delivered, 1);
  assert.ok((await db.query('select 1 from webhook_budgets where scope=$1', [`owner:${team.billingSubject}`])).rowCount);
  assert.equal((await db.query("select count(*)::int n from webhook_budgets where scope='owner:null'")).rows[0].n, 0);

  const feeds = new Feeds(db);
  await feeds.watch('b', 'https://example.com/feed.xml', 'shared');
  assert.equal((await feeds.list('b'))[0]!.name, 'shared');
  await teams.moveBot('u', 'b', null);
  await hooks.create('b', 'personal');
  await feeds.unwatch('b', 'https://example.com/feed.xml');
  assert.deepEqual(await feeds.list('b'), []);
});
