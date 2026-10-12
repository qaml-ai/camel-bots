// What a live event's bot_events row says it did, and where (acted and guild, migrations/063): on a real node and Postgres, with
// Discord faked at its REST boundary and the sandbox scripted (no v8-exec: each event's handler makes the tool calls
// the test gives it), so the dispatcher's record is checked wherever the tests run.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import type { CodeExecutor, Guest } from "../src/runtime/codemode.ts";
import { Rpc, type WireMessage } from "../src/runtime/rpc.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const BOT = "acting";

/** What a handler does: the tool calls it makes, in order (a refused one it catches), and whether it then throws. */
type Script = { calls: Array<{ name: string; args: Record<string, unknown> }>; fail?: boolean };
/** Each event's script, by the text of its message (the sandbox's code carries the event). */
const SCRIPTS: Record<string, Script> = {
  "please answer": { calls: [{ name: "reply", args: { message: "Here you go" } }] },
  "just chatting": { calls: [{ name: "sql_query", args: { sql: "select 1", params: [] } }] },
  "answer where it can't": { calls: [{ name: "discord_send", args: { channel: "200000000000000009", message: "x" } }] },
  // Last: before Node 22.16, node:sqlite has no isTransaction, and a failed event's rollback (local-db.ts) is skipped.
  "answer, then break": { calls: [{ name: "reply", args: { message: "One moment" } }], fail: true },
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
const { pool } = await testDatabase();
const node: BotsNode = await createNode({
  node: "acted-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: sandbox,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
  camelRun: { url: "http://127.0.0.1:9", apiKey: "k" },
});
after(async () => {
  await node.crash().catch(() => {});
  await rest.stop();
});

await node.directory.upsertBot({ id: BOT, name: "acting", description: "Answers when asked" });
await node.directory.bind(BOT, GUILD, [CHANNEL]);
await node.release(BOT, (await node.versions.create(BOT, "/* scripted */", {})).version);

const message = (content: string): MessageEvent => ({
  kind: "message", bot: BOT, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
  message: { id: snowflake(), content, mentionsBot: false },
});

test("record writes whether the handler did something people see (a reply did; reading, or a refused send, didn't), and the event's server", async () => {
  // A DM first: it has no server.
  const dm = await node.dispatcher.dispatch({ ...message("hello in private"), guild: null, channel: "210000000000000001" });
  assert.equal(dm.ran, true, JSON.stringify(dm));
  for (const content of Object.keys(SCRIPTS)) {
    const ran = await node.dispatcher.dispatch(message(content));
    assert.equal(ran.ran, true, `${content}: ${JSON.stringify(ran)}`);
  }
  const { rows } = await node.db.query("select kind, ok, acted, guild from bot_events where bot = $1 order by id", [BOT]);
  assert.deepEqual(rows.map(row => [row.kind, row.ok, row.acted, row.guild]), [
    ["message", true, false, null],
    ["message", true, true, GUILD],
    ["message", true, false, GUILD],
    // The bot isn't added there: refused before Discord was asked.
    ["message", true, false, GUILD],
    // Its reply went out before it failed: people saw it.
    ["message", false, true, GUILD],
  ]);
  assert.equal(rest.find("POST", `/channels/${CHANNEL}/messages`).length, 2);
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
