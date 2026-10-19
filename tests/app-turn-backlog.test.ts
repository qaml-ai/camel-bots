// A bot's events wait their turn on its owner (BotDatabase.beginEvent). When they wait long (a burst of clicks), the
// sender's forward times out and the inbox retries the event while it still waits there (2026-10-19's backlog): the
// retry joins the waiting run rather than queueing again (Dispatcher.runOnce), and an interaction that waited past the
// inbox's deadline, given up on already, is not run late. On a real node over Postgres, v8-exec and SQLite.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { INBOX_LIMITS } from "../src/app/inbox.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { InteractionEvent, MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const BOT_ID = "backlog";

const BOT = `
  export default {
    async message(event, ctx) {
      await ctx.sql.exec("create table if not exists runs (id integer primary key, what text not null)");
      await ctx.sql.exec("insert into runs (what) values (?)", event.message.content);
    },
    async interaction(event, ctx) {
      await ctx.sql.exec("create table if not exists runs (id integer primary key, what text not null)");
      await ctx.sql.exec("insert into runs (what) values (?)", event.customId);
    },
  };
`;

/** A snowflake made `ago` ms in the past, as Discord's interaction ids carry when they were made. */
const madeAgo = (ago: number) => String((BigInt(Date.now() - ago) - 1420070400000n) << 22n);

async function setup() {
  const rest = await new FakeRest().start();
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : { body: {} };
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 2 });
  const node: BotsNode = await createNode({
    node: "node-a", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false },
  });
  after(async () => {
    await node.crash().catch(() => {});
    v8.close();
    await rest.stop();
  });
  const { script, manifest } = await bundleBot({ "bot.ts": BOT }, "bot.ts", { pool: v8 });
  await node.directory.upsertBot({ id: BOT_ID, name: BOT_ID, description: "Records its runs" });
  await node.directory.bind(BOT_ID, GUILD, [CHANNEL]);
  await node.release(BOT_ID, (await node.versions.create(BOT_ID, script, manifest)).version);
  const message = (content: string, delivery = `inbox:${snowflake()}`): MessageEvent => ({
    kind: "message", bot: BOT_ID, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
    message: { id: snowflake(), content, mentionsBot: true }, delivery,
  });
  const click = (customId: string, id: string): InteractionEvent => ({
    kind: "interaction", bot: BOT_ID, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
    customId, interaction: { id, token: "token" }, delivery: `interaction:${id}`,
  });
  const runs = async () => (await node.dispatcher.previewQuery({ store: BOT_ID, sql: "select what from runs order by id" })).rows.map(([what]) => what);
  return { node, message, click, runs };
}

test("a retry of a delivery still running or waiting its turn joins that run: the handler runs once, and both are told it ran", { skip, timeout: 60_000 }, async () => {
  const { node, message, runs } = await setup();
  await node.dispatcher.dispatch(message("first"));
  // Three events of the bot at once, the last a retry of the second while that one still waits its turn.
  const ahead = node.dispatcher.dispatch(message("ahead"));
  const original = message("clicked");
  const run = node.dispatcher.dispatch(original);
  const retry = node.dispatcher.dispatch({ ...original });
  const [, ran, retried] = await Promise.all([ahead, run, retry]);
  assert.equal(ran.ran, true);
  assert.deepEqual(retried, ran);
  assert.deepEqual(await runs(), ["first", "ahead", "clicked"]);
  // Once it has run, a later retry finds it delivered, as before.
  assert.deepEqual(await node.dispatcher.dispatch({ ...original }), { ran: false, reason: "the event was delivered already" });
});

test("an interaction that waited for its turn past the inbox's deadline is not run late; a recent one is", { skip, timeout: 60_000 }, async () => {
  const { node, click, runs } = await setup();
  const late = await node.dispatcher.dispatch(click("late", madeAgo(INBOX_LIMITS.maxAgeMs + 30_000)));
  assert.equal(late.ran, false);
  assert.match((late as { reason: string }).reason, /waited too long/);
  assert.equal((late as { retry?: boolean }).retry, undefined);
  assert.equal((await node.dispatcher.dispatch(click("recent", madeAgo(60_000)))).ran, true);
  assert.deepEqual(await runs(), ["recent"]);
});
