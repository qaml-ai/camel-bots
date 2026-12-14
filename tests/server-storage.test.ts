import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, Schedules } from "../src/app/index.ts";
import { bundleBot, LocalWorkerdExec, type WorkerdClient } from "../src/runtime/index.ts";
import { MemoryObjectStore, type WorkerdBotStore } from "../src/storage/index.ts";
import { PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import type { StorageTurns } from "../src/app/storage-turns.ts";
import type { MessageEvent, PageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { crc32, inflateRawSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CfWorkerdClient } from "../src/runtime/cf-workerd-client.ts";
import { classifyFailure } from "../src/ops/heal.ts";
import { exportBotData } from "../src/app/export.ts";

/** A zip's files by path (its local headers: deflated or stored), each checked against its checksum. */
function unzip(archive: Buffer): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  let at = 0;
  while (archive.readUInt32LE(at) === 0x04034b50) {
    const [method, size, nameLength, extra] = [archive.readUInt16LE(at + 8), archive.readUInt32LE(at + 18), archive.readUInt16LE(at + 26), archive.readUInt16LE(at + 28)];
    const name = archive.subarray(at + 30, at + 30 + nameLength).toString();
    const data = archive.subarray(at + 30 + nameLength + extra, at + 30 + nameLength + extra + size);
    const content = method === 8 ? inflateRawSync(data) : Buffer.from(data);
    assert.equal(crc32(content), archive.readUInt32LE(at + 14));
    files[name] = content;
    at += 30 + nameLength + extra + size;
  }
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
  return files;
}

/** What `sql` finds in an exported SQLite file. */
function read(file: Buffer, sql: string): unknown[][] {
  const path = join(tempDir(), "exported.sqlite");
  writeFileSync(path, file);
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare(sql).all().map(row => Object.values(row as object)); } finally { db.close(); }
}

test("migration transport failures reach live stats and previews as host failures without running the handler", async t => {
  const { pool } = await testDatabase();
  const v8 = new LocalWorkerdExec();
  const rest = await new FakeRest().start();
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  let calls = 0;
  let failure: { status: number; error: string } | undefined;
  const client = new CfWorkerdClient({ retryBaseMs: 0, fetcher: { async fetch(input) {
    assert.match(String(input), /\/migrate$/);
    calls++;
    if (failure) return Response.json({ ok: false, error: failure.error }, { status: failure.status });
    await new Promise(resolve => setTimeout(resolve, 5));
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  } } });
  const node = await createNode({ node: "timeout-test", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test",
    pool: v8, workerdClient: client as unknown as WorkerdClient,
    discord: { token: "fake", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false } });
  t.after(async () => { await node.crash(); v8.close(); await rest.stop(); });
  const bot = "timeout", guild = "100000000000000001", channel = "200000000000000001";
  await node.directory.upsertBot({ id: bot, name: bot, description: "test" });
  await node.directory.bind(bot, guild, [channel]);
  const { script, manifest, handlers } = await bundleBot({ "bot.ts": `
    export const manifest = { storage: "server", migrations: ["create table t (x int)"] };
    export default { async message() { throw new Error("handler ran"); } };
  ` }, "bot.ts", { pool: v8 });
  await node.release(bot, (await node.versions.create(bot, script, manifest, { handlers })).version);
  const event: MessageEvent = { kind: "message", bot, guild, channel, at: Date.now(),
    user: { id: "300000000000000001", name: "test" }, message: { id: snowflake(), content: "test", mentionsBot: true } };
  const result = await node.dispatcher.dispatch(event);
  assert.ok(result.ran && !result.outcome.ok);
  assert.equal(calls, 2, "only one extra long wait");
  assert.equal(result.outcome.reason, "host");
  assert.ok(result.outcome.wallMs > 0);
  assert.match(result.outcome.error!, /^Database migration failed \(100000000000000001\): Bot storage timed out/);
  const { rows } = await node.db.query("select reason, wall_ms, error from bot_events where bot = $1", [bot]);
  assert.deepEqual(rows, [{ reason: "host", wall_ms: result.outcome.wallMs, error: result.outcome.error }]);
  assert.deepEqual(classifyFailure(rows[0].reason, rows[0].error), { class: "not_fixable", kind: "host" });

  // Reuse the same shard. A timed-out migration must not have populated its success cache.
  for (const unavailable of [
    { status: 503, error: "workerd unavailable (internal details)" },
    { status: 400, error: "Durable Object reset because its code was updated." },
  ]) {
    failure = unavailable;
    calls = 0;
    const live = await node.dispatcher.dispatch(event);
    assert.ok(live.ran && !live.outcome.ok);
    assert.equal(calls, client.maxAttempts);
    assert.equal(live.outcome.reason, "host");
    assert.match(live.outcome.error!, /temporarily unavailable/);
    assert.doesNotMatch(live.outcome.error!, /internal details|Durable Object/);

    for (const previewGuild of [null, guild]) {
      calls = 0;
      const preview = await node.dispatcher.preview({ bot, store: bot + "--preview-1", script, manifest, event: { ...event, guild: previewGuild } });
      assert.equal(calls, 1, "neither shared nor server previews may replay migrations");
      assert.equal(preview.outcome.ok, false);
      assert.equal(preview.outcome.reason, "host");
      assert.match(preview.outcome.error!, /temporarily unavailable/);
      assert.doesNotMatch(preview.outcome.error!, /internal details|Durable Object/);
      assert.deepEqual(preview.actions, []);
    }
  }

  for (const refusal of [
    { status: 400, error: 'no such table: "workerd unavailable"' },
    { status: 400, error: "Durable Object reset because its code was updated.: SQLITE_CONSTRAINT" },
    { status: 409, error: "Migration 1 changed after it was applied" },
    { status: 409, error: "Migrations are append-only: an applied migration was removed" },
    { status: 507, error: "The database is full (8192 bytes at most)" },
  ]) {
    failure = refusal;
    calls = 0;
    const invalid = await node.dispatcher.dispatch(event);
    assert.ok(invalid.ran && !invalid.outcome.ok);
    assert.equal(invalid.outcome.reason, "code");
    assert.equal(invalid.outcome.error, `Database migration failed (${guild}): Storage migration failed: ${refusal.error}`);
    assert.equal(calls, 1);
  }
});

test("server stores, shared fallback, previews, append-only migrations and legacy data", { timeout: 120_000 }, async () => {
  const rest = await new FakeRest().start();
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const { pool } = await testDatabase();
  const v8 = new LocalWorkerdExec();
  const node = await createNode({ node: "server-test", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test",
    pool: v8, discord: { token: "fake", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false } });
  after(async () => { await node.crash(); v8.close(); await rest.stop(); });
  const source = (storage: string, migrations = ['create table items (id integer primary key, value text)']) => `
    export const manifest = ${JSON.stringify({ storage, migrations, sharedMigrations: ['create table items (id integer primary key, value text)'] })};
    export default { async message(e,ctx) {
      await ctx.sql.transaction(async () => {
        await ctx.sql.exec('insert into items (value) values (?)', e.message.content);
        await ctx.kv.set('local', e.message.content);
        await ctx.shared.sql.transaction(async () => { await ctx.shared.kv.set('shared', e.message.content); });
      });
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
  await node.db.query("insert into bot_schedule_pauses (bot, name, reason, signature, failures, guild) values ('scoped', 'from-A', 'test', 'test', 50, $1)", [guildA]);
  const pausedA = await node.dispatcher.dispatch(scheduled);
  assert.ok(!pausedA.ran && pausedA.reason === 'the schedule is paused', JSON.stringify(pausedA));
  const sameNameInB = await node.dispatcher.dispatch({ ...scheduled, guild: guildB });
  assert.ok(sameNameInB.ran && sameNameInB.outcome.ok, JSON.stringify(sameNameInB));
  assert.deepEqual(await rows('scoped--g'+guildB, "select value from kv where key='alarm-guild'"), [[JSON.stringify(guildB)]]);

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
  assert.equal(failed.outcome.reason, 'code');
  assert.equal(failedShared.outcome.reason, 'code');
  assert.deepEqual(await rows('scoped--g'+guildA,'select value from items'),[['A'],['A2']]);
  const omittedShared = source('server', ['create table items (id integer primary key, value text)', 'alter table items add column extra text'])
    .replace(',"sharedMigrations":["create table items (id integer primary key, value text)"]', '');
  await release(omittedShared);
  const omitted = await node.dispatcher.dispatch(event(guildA, 'never-omitted-shared'));
  assert.ok(omitted.ran && !omitted.outcome.ok && omitted.outcome.error?.includes('shared'), JSON.stringify(omitted));
  assert.deepEqual(await rows('scoped--g' + guildA, 'select value from items'), [['A'], ['A2']]);
  const queueHost = node.dispatcher as unknown as {
    storageQueue(bot: string): StorageTurns;
    releaseStorageQueue(bot: string, queue: StorageTurns, release: () => void): void;
  };
  const queue = queueHost.storageQueue('scoped');
  const releaseBusy = await queue.enter('background');
  try {
    const page: PageEvent = {
      kind: 'page', bot: 'scoped', guild: guildB, channel: null, at: Date.now() - PAGE_LIMITS.wallMs + 50,
      user: { id: '300000000000000001', name: 'test' }, op: 'data', name: 'page', args: {},
      call: { id: 'deadline-page', user: { id: '300000000000000001', name: 'test' }, rights: 'owner',
        guild: { id: guildB, name: 'test' }, channel: null, surface: 'web', instance: null, preview: false },
    };
    const expired = await node.dispatcher.dispatch(page);
    assert.ok(!expired.ran && expired.reason === 'page_call_expired', JSON.stringify(expired));
    assert.equal(queue.queued, 1, 'the expired page leaves only the active event in the bot queue');
  } finally { queueHost.releaseStorageQueue('scoped', queue, releaseBusy); }
  const recorded = await node.db.query("select reason, error from bot_events where bot='scoped' and not ok order by at desc limit 1");
  assert.match(recorded.rows[0].error,/migration/);
  assert.equal(recorded.rows[0].reason, "code");
});

test("a queued server event opens its database after idle eviction and keeps its data", { timeout: 30_000 }, async t => {
  const rest = await new FakeRest().start();
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const { pool } = await testDatabase();
  const v8 = new LocalWorkerdExec();
  const node = await createNode({ node: "queued-server-test", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test",
    pool: v8, discord: { token: "fake", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false } });
  t.after(async () => { await node.crash(); v8.close(); await rest.stop(); });
  const bot = "queued", guild = "100000000000000001", store = `${bot}--g${guild}`;
  await node.directory.upsertBot({ id: bot, name: bot, description: "test" });
  await node.directory.bind(bot, guild, ["200000000000000001"]);
  const bundled = await bundleBot({ "bot.ts": `
    export const manifest = { storage: "server", migrations: ["create table items (id integer primary key, value text)"] };
    export default { async message(e, ctx) {
      await ctx.sql.exec("insert into items (value) values (?)", e.message.content);
      await ctx.shared.kv.set("latest", e.message.content);
    }};
  ` }, "bot.ts", { pool: v8 });
  await node.release(bot, (await node.versions.create(bot, bundled.script, bundled.manifest)).version);
  const event = (content: string): MessageEvent => ({ kind: "message", bot, guild, channel: "200000000000000001",
    user: { id: "300000000000000001", name: "test" }, at: Date.now(), message: { id: snowflake(), content, mentionsBot: true } });
  const seeded = await node.dispatcher.dispatch(event("before"));
  assert.ok(seeded.ran && seeded.outcome.ok, JSON.stringify(seeded));
  const storeHost = (node.dispatcher as unknown as { options: { store: WorkerdBotStore } }).options.store;
  const previous = await storeHost.open(store);
  const open = storeHost.open.bind(storeHost);
  let serverOpens = 0;
  storeHost.open = id => { if (id === store) serverOpens++; return open(id); };
  const queueHost = node.dispatcher as unknown as {
    storageQueue(bot: string): StorageTurns;
    releaseStorageQueue(bot: string, queue: StorageTurns, release: () => void): void;
  };
  const queue = queueHost.storageQueue(bot), releaseBusy = await queue.enter("background");
  const enter = queue.enter.bind(queue);
  let reachedQueue!: () => void;
  const queued = new Promise<void>(resolve => { reachedQueue = resolve; });
  queue.enter = (...args) => { const turn = enter(...args); reachedQueue(); return turn; };
  const pending = node.dispatcher.dispatch(event("after"));
  try {
    await queued;
    const openedWhileWaiting = serverOpens;
    await storeHost.release(store);
    releaseBusy();
    const result = await pending;
    assert.ok(result.ran && result.outcome.ok, JSON.stringify(result));
    assert.equal(openedWhileWaiting, 0, "the queued event has not opened its server store");
    assert.equal(serverOpens, 1, "the granted turn opens the released server store once");
    assert.notEqual(await open(store), previous);
    assert.deepEqual((await node.dispatcher.previewQuery({ store, sql: "select value from items order by id" })).rows, [["before"], ["after"]]);
    assert.deepEqual((await node.dispatcher.previewQuery({ store: bot, sql: "select value from kv where key = 'latest'" })).rows, [['"after"']]);
  } finally {
    queue.enter = enter;
    queueHost.releaseStorageQueue(bot, queue, releaseBusy);
    await pending.catch(() => {});
    storeHost.open = open;
  }

  // Its export: a zip of the shared database and each server's. A server without a database is not made one.
  assert.deepEqual(await node.dispatcher.serverDatabases(bot), [guild]);
  assert.equal(await node.dispatcher.exportServerDatabase(bot, "100000000000000009"), null);
  assert.deepEqual(await node.dispatcher.serverDatabases(bot), [guild]);
  const exported = await exportBotData(node.dispatcher, node.db, bot);
  assert.equal(exported.zip, true);
  assert.ok(exported.data instanceof ReadableStream, "streamed");
  const files = unzip(Buffer.from(await new Response(exported.data).arrayBuffer()));
  assert.deepEqual(Object.keys(files), ["shared.sqlite", `servers/${guild}.sqlite`]);
  for (const file of Object.values(files)) assert.equal(file.subarray(0, 15).toString(), "SQLite format 3");
  assert.deepEqual(read(files[`servers/${guild}.sqlite`], "select value from items order by id"), [["before"], ["after"]]);
  assert.deepEqual(read(files["shared.sqlite"], "select value from kv where key = 'latest'"), [['"after"']]);
  assert.deepEqual(read(files["shared.sqlite"], "select count(*) from sqlite_schema where name = 'items'"), [[0]]);

  // A bot with one database: its SQLite file itself, byte for byte what exportDatabase gives, as before.
  const single = "single";
  await node.directory.upsertBot({ id: single, name: single, description: "test" });
  await node.directory.bind(single, guild, ["200000000000000001"]);
  const plain = await bundleBot({ "bot.ts": `
    export default { async message(e, ctx) {
      await ctx.sql.exec("create table if not exists items (id integer primary key, value text)");
      await ctx.sql.exec("insert into items (value) values (?)", e.message.content);
    }};
  ` }, "bot.ts", { pool: v8 });
  await node.release(single, (await node.versions.create(single, plain.script, plain.manifest)).version);
  const ran = await node.dispatcher.dispatch({ ...event("only"), bot: single });
  assert.ok(ran.ran && ran.outcome.ok, JSON.stringify(ran));
  const one = await exportBotData(node.dispatcher, node.db, single);
  assert.equal(one.zip, false);
  assert.ok(one.data instanceof ArrayBuffer);
  assert.ok(Buffer.from(one.data).equals(Buffer.from(await node.dispatcher.exportDatabase(single))), "the same bytes as the database's own export");
  assert.deepEqual(read(Buffer.from(one.data), "select value from items"), [["only"]]);
  assert.deepEqual(await node.dispatcher.serverDatabases(single), []);

  // One server's database is deleted in the bot's storage turn (a preview's, reset on its own): not under an event.
  const turn = queueHost.storageQueue(bot), hold = await turn.enter("background");
  let destroyed = false;
  const destroying = node.dispatcher.destroy(store).then(() => { destroyed = true; });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(destroyed, false, "it waits for the turn");
  assert.deepEqual(await node.dispatcher.serverDatabases(bot), [guild]);
  queueHost.releaseStorageQueue(bot, turn, hold);
  await destroying;
  assert.deepEqual(await node.dispatcher.serverDatabases(bot), []);
  const again = await node.dispatcher.dispatch(event("fresh"));
  assert.ok(again.ran && again.outcome.ok, JSON.stringify(again));
  assert.deepEqual((await node.dispatcher.previewQuery({ store, sql: "select value from items order by id" })).rows, [["fresh"]]);
});
