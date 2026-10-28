// What a live event's bot_events row says it did, and where (acted and guild, migrations/063; worked, migrations/065):
// on a real node and Postgres, with Discord faked at its REST boundary, camelRun faked (tests/camelrun.ts), a local
// server for ctx.fetch, and the sandbox scripted (no v8-exec: each event's handler makes the tool calls the test gives
// it), so the dispatcher's record is checked wherever the tests run.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createNode, type BotsNode } from "../src/app/index.ts";
import type { CodeExecutor, Guest } from "../src/runtime/codemode.ts";
import { Rpc, type WireMessage } from "../src/runtime/rpc.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { MessageEvent } from "../src/types.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const BOT = "acting";

// An outside service for ctx.fetch.
let fetched = 0;
const service = createServer((_req, res) => { fetched++; res.end("sunny"); });
await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
const serviceUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;

/** What a handler does: the tool calls it makes, in order (a refused one it catches), and whether it then throws. */
type Script = { calls: Array<{ name: string; args: Record<string, unknown> }>; fail?: boolean };
const sql = (text: string) => ({ name: "sql_exec", args: { sql: text, params: [] } });
const COUNT = "insert into xp (user, n) values ('ana', 1) on conflict (user) do update set n = n + 1";
/** Each event's script, by the text of its message (the sandbox's code carries the event). */
const SCRIPTS: Record<string, Script> = {
  "please answer": { calls: [{ name: "reply", args: { message: "Here you go" } }] },
  "just chatting": { calls: [{ name: "sql_query", args: { sql: "select 1", params: [] } }] },
  "answer where it can't": { calls: [{ name: "discord_send", args: { channel: "200000000000000009", message: "x" } }] },
  // Work nobody sees: an XP counter, an outside service, AI, a reminder set and one taken back.
  "count my xp": { calls: [sql("create table if not exists xp (user text primary key not null, n integer not null)"), sql(COUNT)] },
  "count, then take it back": { calls: [{ name: "sql_begin", args: {} }, sql(COUNT), { name: "sql_rollback", args: {} }] },
  "look it up": { calls: [{ name: "fetch", args: { url: `${serviceUrl}/weather` } }] },
  "look somewhere closed": { calls: [{ name: "fetch", args: { url: "http://10.0.0.1/" } }] },
  "ask the AI": { calls: [{ name: "ai", args: { prompt: "a fun fact" } }] },
  "remind me later": { calls: [{ name: "schedule_at", args: { name: "later", when: 3_600_000 } }] },
  "never mind the reminder": { calls: [{ name: "schedule_cancel", args: { name: "later" } }] },
  "never mind, again": { calls: [{ name: "schedule_cancel", args: { name: "later" } }] },
  "answer and count": { calls: [{ name: "reply", args: { message: "Level up" } }, sql(COUNT)] },
  // Last: before Node 22.16, node:sqlite has no isTransaction, and a failed event's rollback (local-db.ts) is skipped.
  "answer, count, then break": { calls: [{ name: "reply", args: { message: "One moment" } }, sql(COUNT)], fail: true },
};

/** A sandbox that runs no code: it answers the runtime's `execute` with the event's script, over the wire's own Rpc. */
const sandbox: CodeExecutor = {
  open(): Guest {
    let listener: (message: unknown) => void = () => {};
    const rpc = new Rpc(message => listener(message));
    rpc.handler = async (method, params) => {
      if (method !== "execute") throw new Error(`unexpected ${method}`);
      const script = Object.entries(SCRIPTS).find(([text]) => String(params.code).includes(text))?.[1] ?? { calls: [] };
      for (const call of script.calls) await rpc.request("tool", call).catch(() => {});
      const result = script.fail ? { ok: false, error: { message: "boom", stack: "" } } : { ok: true, handled: true };
      return { output: [JSON.stringify(result)], truncated: false, returned: { index: 0, json: true, truncated: false } };
    };
    return { dispatched: true, send: (message: WireMessage) => void rpc.receive(message), listen: onMessage => { listener = onMessage; }, end: () => rpc.close() };
  },
};

const rest = await new FakeRest().start();
rest.handler = req => {
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const camelRun = await fakeCamelRun();
const { pool } = await testDatabase();
const node: BotsNode = await createNode({
  node: "acted-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: sandbox,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey },
  outbound: { allowHttp: true, allow: ["127.0.0.1/32"] },
});
after(async () => {
  await node.crash().catch(() => {});
  await Promise.all([rest.stop(), camelRun.close(), new Promise(resolve => service.close(resolve))]);
});

await node.directory.upsertBot({ id: BOT, name: "acting", description: "Answers when asked" });
await node.directory.bind(BOT, GUILD, [CHANNEL]);
await node.release(BOT, (await node.versions.create(BOT, "/* scripted */", {})).version);

// Each from the inbox, as the gateway's are: with its delivery, whose row in the bot's database is camel's, not the bot's.
let delivered = 0;
const message = (content: string): MessageEvent => ({
  kind: "message", bot: BOT, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
  message: { id: snowflake(), content, mentionsBot: false }, delivery: `inbox:${++delivered}`,
});

test("record writes whether the handler did something people see (acted) and whether it worked unseen (worked), each on its own, and the event's server", async () => {
  // A DM first: it has no server. Its delivery makes the deliveries table, which is no work of the bot's.
  const dm = await node.dispatcher.dispatch({ ...message("hello in private"), guild: null, channel: "210000000000000001" });
  assert.equal(dm.ran, true, JSON.stringify(dm));
  for (const content of Object.keys(SCRIPTS)) {
    const ran = await node.dispatcher.dispatch(message(content));
    assert.equal(ran.ran, true, `${content}: ${JSON.stringify(ran)}`);
    assert.equal(ran.ran && ran.outcome.ok, !SCRIPTS[content].fail, content);
  }
  const { rows } = await node.db.query("select kind, ok, acted, worked, guild from bot_events where bot = $1 order by id", [BOT]);
  assert.deepEqual(rows.map(row => [row.ok, row.acted, row.worked, row.guild]), [
    [true, false, false, null],
    // A reply: seen, no work besides.
    [true, true, false, GUILD],
    // A read is neither.
    [true, false, false, GUILD],
    // The bot isn't added there: refused before Discord was asked.
    [true, false, false, GUILD],
    // Its XP saved (the table it made alone wouldn't be).
    [true, false, true, GUILD],
    // Saved, then rolled back by the bot itself: nothing kept.
    [true, false, false, GUILD],
    // An outside service called; a refused fetch reached none.
    [true, false, true, GUILD],
    [true, false, false, GUILD],
    // AI; a reminder set, then cancelled; cancelling it again cancels nothing.
    [true, false, true, GUILD],
    [true, false, true, GUILD],
    [true, false, true, GUILD],
    [true, false, false, GUILD],
    // Both.
    [true, true, true, GUILD],
    // Its reply went out before it failed: people saw it. Its count was rolled back with the rest: no work.
    [false, true, false, GUILD],
  ]);
  assert.ok(rows.every(row => row.kind === "message"));
  assert.equal(rest.find("POST", `/channels/${CHANNEL}/messages`).length, 3);
  assert.deepEqual([fetched, camelRun.runs.length], [1, 1]);
});

test("record writes a schedule's name, for its owner's Activity to say which one ran", async () => {
  // A bot of its own: the failed event above may leave the other's database mid-transaction on an older Node.
  const bot = "scheduled";
  await node.directory.upsertBot({ id: bot, name: "scheduled", description: "Posts in the morning" });
  await node.release(bot, (await node.versions.create(bot, "/* scripted */", {})).version);
  const at = Date.now();
  const ran = await node.dispatcher.dispatch({ kind: "schedule", bot, name: "morning-post", guild: null, channel: null, user: null, at, scheduledAt: at, firedAt: at });
  assert.equal(ran.ran, true, JSON.stringify(ran));
  const { rows } = await node.db.query("select name, ok, acted, guild from bot_events where bot = $1 and kind = 'schedule'", [bot]);
  assert.deepEqual(rows.map(row => [row.name, row.ok, row.acted, row.guild]), [["morning-post", true, false, null]]);
});

test("record writes a grouped command by its group and name (\"verify setup\"), so two groups' setups stay apart", async () => {
  const bot = "grouped";
  await node.directory.upsertBot({ id: bot, name: "grouped", description: "Two setups" });
  await node.release(bot, (await node.versions.create(bot, "/* scripted */", {})).version);
  for (const group of ["mod", "verify", undefined]) {
    const ran = await node.dispatcher.dispatch({
      kind: "command", bot, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(), name: "setup",
      ...(group ? { group } : {}), options: {}, interaction: { id: snowflake(), token: "t" },
    });
    assert.equal(ran.ran, true, JSON.stringify(ran));
  }
  const { rows } = await node.db.query("select name from bot_events where bot = $1 and kind = 'command' order by id", [bot]);
  assert.deepEqual(rows.map(row => row.name), ["mod setup", "verify setup", "setup"]);
});

test("record keeps the event its handler got with every failure, and the first 2 successes a day per kind and name (bot_event_payloads)", async () => {
  const { rows } = await node.db.query(`
    select e.ok, p.kind, p.name, p.payload from bot_event_payloads p join bot_events e on e.id = p.event_id where p.bot = $1 order by p.event_id`, [BOT]);
  assert.deepEqual(rows.map(row => [row.ok, row.kind, row.name, row.payload.message?.content ?? null]), [
    [true, "message", null, "hello in private"],
    [true, "message", null, "please answer"],
    [false, "message", null, "answer, count, then break"],
  ]);
  // As the handler got it: no delivery key.
  assert.equal(rows[2].payload.delivery, undefined);
  assert.equal(rows[2].payload.channel, CHANNEL);
  // A schedule is its own kind and name: its first success is kept.
  const { rows: alarms } = await node.db.query("select kind, name from bot_event_payloads where bot = 'scheduled'");
  assert.deepEqual(alarms, [{ kind: "schedule", name: "morning-post" }]);
});
