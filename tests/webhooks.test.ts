import { test } from "node:test";
import assert from "node:assert/strict";
import { Webhooks, webhookEvent } from "../src/app/webhooks.ts";
import { HmacCalls, safeEqual } from "../src/runtime/webhook-crypto.ts";
import { testDatabase } from "./storage-helpers.ts";

/**
 * Webhook rate limits count per calendar minute of the database's clock (`date_trunc('minute', now())`), so a burst that
 * crosses into the next minute starts its count again and a request meant to be refused gets through. Start bursts with
 * at least `seconds` left in the minute.
 */
async function roomInMinute(db: { query: (sql: string) => Promise<{ rows: { left: number }[] }> }, seconds = 10) {
  const { rows: [row] } = await db.query("select 60 - extract(second from clock_timestamp())::float8 as left");
  if (row.left < seconds) await new Promise(resolve => setTimeout(resolve, row.left * 1000 + 100));
}

test("webhooks preserve bytes and strip hop-by-hop and credential headers", async () => {
  const bytes = new Uint8Array([0, 255, 13, 10]);
  const event = await webhookEvent("b", "github", new Request("https://local/hooks/b/github/token?a=1&a=2", {
    method: "POST", body: bytes, headers: { connection: "x-private", "x-private": "gone", authorization: "secret", "x-hub-signature-256": "sha256=test",
      "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "203.0.113.9", "x-amzn-trace-id": "Root=1" },
  }));
  assert.equal(event.rawBody, Buffer.from(bytes).toString("base64"));
  assert.equal(event.headers.connection, undefined);
  assert.equal(event.headers["x-private"], undefined);
  assert.equal(event.headers.authorization, undefined);
  assert.equal(event.headers["x-hub-signature-256"], "sha256=test");
  // The sender's address, as our proxies add it, is not the bot's.
  assert.ok(!JSON.stringify(event).includes("203.0.113.9"));
  assert.equal(event.headers["x-amzn-trace-id"], undefined);
  assert.equal("body" in event, false, "the body crosses once, as rawBody");
  assert.deepEqual({ ...event.query }, { a: ["1", "2"] });
  await assert.rejects(webhookEvent("b", "x", new Request("https://local", { method: "POST", body: "x".repeat(262145) })), /256/);
});

test("signature helpers use exact bytes, reject algorithms and compare safely", async () => {
  const calls = new HmacCalls();
  await calls.call({ id: "1", algorithm: "sha256", key: "key" });
  await calls.call({ id: "1", data: "The quick brown " });
  await calls.call({ id: "1", data: { $bytes: Buffer.from("fox jumps over the lazy dog").toString("base64") } });
  assert.equal(await calls.call({ id: "1", finish: true }), "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  assert.equal(safeEqual("same", "same"), true);
  assert.equal(safeEqual("same", "other"), false);
  await assert.rejects(calls.call({ id: "2", algorithm: "md5", key: "key" }), /algorithm/);
});

test("hooks are scoped, rotate, survive sync, enforce live state and shared limits", async () => {
  const { pool } = await testDatabase(); const db = pool();
  await db.query("insert into users (id, name) values ('u', 'User')");
  await db.query("insert into app_bots (bot, owner) values ('b', 'u')");
  await db.query("insert into bot_versions (bot, version, script, manifest) values ('b', 1, '', '{}')");
  await db.query("insert into bot_releases (bot, version) values ('b', 1)");
  const hooks = new Webhooks(db, "https://bots.example");
  const created = await hooks.create("b", "github");
  assert.match(created.url, /^https:\/\/bots.example\/hooks\/b\/github\/[\w-]{43}$/);
  assert.equal((await hooks.create("b", "github")).url, created.url);
  await hooks.sync("b", { webhooks: [{ name: "github" }] }, db);
  assert.equal((await hooks.list("b"))[0].url, created.url);
  const delivered: unknown[] = [];
  const accept = async (_key: string, events: unknown[]) => { return () => { delivered.push(...events); }; };
  const post = (url: string) => hooks.receive(new Request(url, { method: "POST", body: "{}" }), accept);
  await roomInMinute(db); // the 30 a minute below all count in one minute
  assert.equal((await post(created.url)).status, 202);
  assert.equal(delivered.length, 1);
  const rotated = await hooks.rotate("b", "github");
  assert.notEqual(created.url, rotated.url);
  assert.equal((await post(created.url)).status, 404);
  await db.query("update app_bots set paused = true where bot = 'b'");
  assert.equal((await post(rotated.url)).status, 503);
  await db.query("update app_bots set paused = false where bot = 'b'");
  for (let i = 0; i < 29; i++) assert.equal((await post(rotated.url)).status, 202);
  assert.equal((await post(rotated.url)).status, 429);
  await db.query("delete from bot_releases where bot = 'b'");
  assert.equal((await post(rotated.url)).status, 410);
});

test("admission and durable write share one connection; failed inserts roll back quotas", async () => {
  const { Inbox } = await import("../src/app/inbox.ts");
  const { pool } = await testDatabase(); const db = pool();
  await db.query("insert into users (id,name) values ('u','User')");
  await db.query("insert into app_bots(bot,owner) values ('b','u')");
  await db.query("insert into bot_versions(bot,version,script,manifest) values('b',1,'','{}')");
  await db.query("insert into bot_releases(bot,version) values('b',1)");
  const hooks = new Webhooks(db, "https://example.com");
  const hook = await hooks.create("b", "test");
  const request = () => new Request(hook.url, { method: "POST", body: "payload" });
  let dispatched = 0;
  const inbox = new Inbox({ db, node: "n", session: () => "s", dispatch: async () => { dispatched++; return { ran: true, node: "n", outcome: { ok: true, wallMs: 0, logs: [] } }; } });
  assert.equal((await hooks.receive(request(), async () => { throw new Error("storage unavailable"); })).status, 503);
  assert.equal((await db.query("select * from webhook_budgets")).rowCount, 0);
  const response = await hooks.receive(request(), (key, events, sql) => inbox.prepare(key, events, sql));
  assert.equal(response.status, 202);
  await Promise.all(inbox.running);
  assert.equal(dispatched, 1);
  const { rows: [kept] } = await db.query("select events,done_at from event_inbox");
  assert.ok(kept.done_at);
  assert.deepEqual(kept.events, [{ bot: "b", kind: "webhook" }]);
});

test("concurrent hook requests share bot limits across service instances", async () => {
  const { pool } = await testDatabase(); const db = pool();
  await db.query("insert into users(id,name) values('u','User')");
  await db.query("insert into app_bots(bot,owner) values('b','u')");
  await db.query("insert into bot_versions(bot,version,script,manifest) values('b',1,'','{}')");
  await db.query("insert into bot_releases(bot,version) values('b',1)");
  const hooks = new Webhooks(db, "https://example.com");
  const other = new Webhooks(db, "https://example.com");
  const urls: string[] = [];
  for (let i = 0; i < 10; i++) urls.push((await hooks.create("b", `hook${i}`)).url);
  await assert.rejects(hooks.create("b", "overflow"), /limit/);
  await roomInMinute(db); // 60 a minute for the bot: the 70 below must land in one minute
  const statuses = await Promise.all(Array.from({ length: 70 }, (_, i) => (i % 2 ? hooks : other).receive(
    new Request(urls[i % 10], { method: "POST", body: "{}" }), async () => () => {},
  ).then(r => r.status)));
  assert.equal(statuses.filter(s => s === 202).length, 60);
  assert.equal(statuses.filter(s => s === 429).length, 10);
  await db.query("update webhook_budgets set minute=now()-interval '2 minutes', daily=2000 where scope='bot:b'");
  assert.equal((await hooks.receive(new Request(urls[0], { method: "POST" }), async () => () => {})).status, 429);
});

test("an address guessing URLs is refused before any lookup; undelivered payloads cap admission", async () => {
  const { pool } = await testDatabase(); const db = pool();
  await db.query("insert into users (id,name) values ('u','User')");
  await db.query("insert into app_bots(bot,owner) values ('b','u')");
  await db.query("insert into bot_versions(bot,version,script,manifest) values('b',1,'','{}')");
  await db.query("insert into bot_releases(bot,version) values('b',1)");
  const hooks = new Webhooks(db, "https://example.com");
  const hook = await hooks.create("b", "test");
  const post = (url: string, ip: string) => hooks.receive(new Request(url, { method: "POST", body: "{}", headers: { "cf-connecting-ip": ip } }), async () => () => {});
  const guess = `https://example.com/hooks/b/test/${"A".repeat(43)}`;
  for (let i = 0; i < 120; i++) assert.equal((await post(guess, "203.0.113.1")).status, 404);
  let queries = 0;
  const query = db.query.bind(db);
  db.query = ((...args: Parameters<typeof db.query>) => { queries++; return query(...args); }) as typeof db.query;
  assert.equal((await post(guess, "203.0.113.1")).status, 429);
  assert.equal((await post(hook.url, "203.0.113.1")).status, 429);
  assert.equal(queries, 0);
  db.query = query;
  assert.equal((await post(hook.url, "203.0.113.2")).status, 202);
  // Twenty of the bot's payloads waiting to run fill its line; one run frees a place.
  for (let i = 0; i < 20; i++) await db.query("insert into event_inbox (key, events) values ($1, '[]')", [`webhook:b:${i}`]);
  assert.equal((await post(hook.url, "203.0.113.2")).status, 429);
  await db.query("update event_inbox set done_at = now() where key = 'webhook:b:0'");
  assert.equal((await post(hook.url, "203.0.113.2")).status, 202);
});
