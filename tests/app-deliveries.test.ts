// A delivery (an inbox key, an agent turn's) runs its handler once (Dispatcher.runHere): on a real node over Postgres,
// v8-exec and SQLite, with Discord faked at its REST boundary. Its record is written as the event commits, outside a
// transaction the handler left open; and when the handler's writes can't be saved, it is recorded alone, the event
// ends, and the bot's next event runs.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const BOT_ID = "deliveries";

// What it does is the message's text. The slow write is an INSERT stopped at its statement deadline: SQLite rolls the
// whole event's transaction back with it, so nothing of the event can be saved, though the bot carries on.
const BOT = `
  export default {
    async message(event, ctx) {
      const how = event.message.content;
      await ctx.sql.exec("create table if not exists runs (id integer primary key, how text not null)");
      await ctx.sql.exec("insert into runs (how) values (?)", how);
      if (how === "unawaited") ctx.sql.transaction(async sql => { await sql.exec("insert into runs (how) values (?)", how + ", in its transaction"); });
      if (how === "never committed") ctx.sql.transaction(async sql => { await sql.exec("insert into runs (how) values (?)", how + ", in its transaction"); await new Promise(() => {}); });
      if (how === "slow write, caught") {
        try { await ctx.sql.exec("insert into runs (how) select 'never' where (with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) from c) > 0"); }
        catch (error) { console.log("caught: " + error.message); }
      }
    },
  };
`;

async function setup() {
  const rest = await new FakeRest().start();
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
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

  /** A message event, delivered as the inbox delivers it: under its key. */
  const message = (content: string): MessageEvent => ({
    kind: "message", bot: BOT_ID, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
    message: { id: snowflake(), content, mentionsBot: true }, delivery: `inbox:${snowflake()}`,
  });
  // A bot whose event was never ended waits on it in every later one: fail then, rather than hang the suite.
  const dispatch = (event: MessageEvent) => Promise.race([
    node.dispatcher.dispatch(event),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`"${event.message.content}" was still waiting after 15 s`)), 15_000).unref()),
  ]);
  /** What the bot's database holds: its runs, and the deliveries recorded. */
  const rows = async () => ({
    runs: (await node.dispatcher.previewQuery({ store: BOT_ID, sql: "select how from runs order by id" })).rows.map(([how]) => how),
    deliveries: (await node.dispatcher.previewQuery({ store: BOT_ID, sql: "select id from _camel_deliveries" })).rows.map(([id]) => id).sort(),
  });
  const ran = async () => (await node.db.query("select count(*)::int as n from bot_events where bot = $1", [BOT_ID])).rows[0].n as number;
  return { node, message, dispatch, rows, ran };
}

test("a handler that leaves its ctx.sql.transaction() unawaited: its delivery is recorded, and a retry does not run it again", { skip, timeout: 60_000 }, async () => {
  const { message, dispatch, rows, ran } = await setup();
  const unawaited = message("unawaited"), open = message("never committed");
  for (const event of [unawaited, open]) {
    const first = await dispatch(event);
    assert.ok(first.ran && first.outcome.ok, JSON.stringify(first));
    // Retried, as the inbox's sweep would after losing the answer: the handler does not run again.
    assert.deepEqual(await dispatch(event), { ran: false, reason: "the event was delivered already", skipped: true });
  }
  assert.equal(await ran(), 2);
  // The transaction that finished as the handler's calls settled is kept; the one left open is rolled back at the
  // event's end, and the delivery, recorded after it, with the rest.
  assert.deepEqual(await rows(), {
    runs: ["unawaited", "unawaited, in its transaction", "never committed"],
    deliveries: [unawaited.delivery, open.delivery].sort(),
  });
});

test("a handler whose writes can't be saved: its delivery is recorded alone, a retry does not run it again, and the bot's next event runs", { skip, timeout: 60_000 }, async () => {
  const { message, dispatch, rows, ran } = await setup();
  const slow = message("slow write, caught");
  const first = await dispatch(slow);
  assert.ok(first.ran, JSON.stringify(first));
  assert.equal(first.outcome.ok, false);
  assert.equal(first.outcome.reason, "code");
  assert.match(first.outcome.error!, /^The event's writes were not saved: The statement ran longer than 1000 ms/);
  assert.match(first.outcome.logs[0]!.message, /caught: The statement ran longer than 1000 ms/);
  assert.deepEqual(await dispatch(slow), { ran: false, reason: "the event was delivered already", skipped: true });

  const next = message("after");
  const second = await dispatch(next);
  assert.ok(second.ran && second.outcome.ok, JSON.stringify(second));
  assert.equal(await ran(), 2);
  assert.deepEqual(await rows(), { runs: ["after"], deliveries: [slow.delivery, next.delivery].sort() });
});
