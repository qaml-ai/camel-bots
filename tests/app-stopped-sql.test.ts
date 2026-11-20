// A handler stopped by a limit with SQL still queued, on a real node, Postgres and the bot's SQLite worker, with the
// sandbox scripted (no v8-exec: each event's guest makes the tool calls the test gives it, then ends as it says): what
// it left queued must not run in the bot's next event, here the one that records its delivery alone.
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
const BOT = "stopping";

/** What a handler does: the tool calls it makes, awaited in order, or (`stop`) sent at once, then ended with v8-exec's error for a limit. */
type Script = { calls: Array<{ name: string; args: Record<string, unknown> }>; stop?: string };
const SCRIPTS: Record<string, Script> = {
  "make the table": { calls: [{ name: "sql_exec", args: { sql: "create table notes (id integer primary key, v text)", params: [] } }] },
  "write, then spin": {
    calls: [
      // A few hundred milliseconds, within the statement deadline: still running when the guest is killed.
      { name: "sql_query", args: { sql: "with recursive c(x) as (select 1 union all select x + 1 from c where x < 2000000) select count(*) from c", params: [] } },
      { name: "sql_exec", args: { sql: "insert into notes (v) values ('late')", params: [] } },
    ],
    stop: "CPU limit exceeded",
  },
};

const sandbox: CodeExecutor = {
  open(): Guest {
    let listener: (message: unknown) => void = () => {};
    const rpc = new Rpc(message => listener(message));
    rpc.handler = async (method, params) => {
      if (method !== "execute") throw new Error(`unexpected ${method}`);
      const script = Object.entries(SCRIPTS).find(([text]) => String(params.code).includes(text))?.[1] ?? { calls: [] };
      if (script.stop) {
        for (const call of script.calls) void rpc.request("tool", call).catch(() => {});
        throw new Error(script.stop);
      }
      for (const call of script.calls) await rpc.request("tool", call);
      return { output: [JSON.stringify({ ok: true, handled: true })], truncated: false, returned: { index: 0, json: true, truncated: false } };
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
  node: "stopped-sql-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: sandbox,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
  camelRun: { url: "http://127.0.0.1:9", apiKey: "k", configureCredits: false },
});
after(async () => {
  await node.crash().catch(() => {});
  await rest.stop();
});

await node.directory.upsertBot({ id: BOT, name: "stopping", description: "Writes, then spins" });
await node.directory.bind(BOT, GUILD, [CHANNEL]);
await node.release(BOT, (await node.versions.create(BOT, "/* scripted */", {})).version);

const message = (content: string, delivery?: string): MessageEvent => ({
  kind: "message", bot: BOT, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
  message: { id: snowflake(), content, mentionsBot: false }, ...(delivery ? { delivery } : {}),
});

test("a handler killed with SQL queued: its delivery is recorded alone, and what it queued never lands", async () => {
  const made = await node.dispatcher.dispatch(message("make the table"));
  assert.equal(made.ran && made.outcome.ok, true, JSON.stringify(made));

  const event = message("write, then spin", "inbox-1");
  const stopped = await node.dispatcher.dispatch(event);
  assert.equal(stopped.ran && stopped.outcome.reason, "cpu", JSON.stringify(stopped));
  // Its delivery was recorded (alone): sent again, it does not run again.
  const again = await node.dispatcher.dispatch(event);
  assert.deepEqual(again, { ran: false, reason: "the event was delivered already", skipped: true });

  const notes = await node.dispatcher.previewQuery({ store: BOT, sql: "select count(*) as n from notes" });
  assert.deepEqual(notes.rows, [[0]]);
});
