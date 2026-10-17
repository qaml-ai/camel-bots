// A bot's logs are trimmed back to LOGS_PER_BOT on its first event after the node starts, then only once it has
// written LOGS_TRIM_EVERY more lines (Dispatcher.record), not on every event: on a real node over Postgres and v8-exec.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, LOGS_PER_BOT, LOGS_TRIM_EVERY, type BotsNode } from "../src/app/index.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { MessageEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const BOT_ID = "logger";

// Logs as many lines as the message says.
const BOT = `
  export default {
    async message(event) { for (let i = 0; i < Number(event.message.content); i++) console.log("line", i); },
  };
`;

test("a bot's logs are trimmed on its first event here, then every LOGS_TRIM_EVERY lines", { skip, timeout: 60_000 }, async () => {
  const rest = await new FakeRest().start();
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 1 });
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
  await node.directory.upsertBot({ id: BOT_ID, name: BOT_ID, description: "Logs" });
  await node.directory.bind(BOT_ID, GUILD, [CHANNEL]);
  await node.release(BOT_ID, (await node.versions.create(BOT_ID, script, manifest)).version);

  const send = (lines: number) => node.dispatcher.dispatch({
    kind: "message", bot: BOT_ID, guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
    message: { id: snowflake(), content: String(lines), mentionsBot: true }, delivery: `inbox:${snowflake()}`,
  } satisfies MessageEvent);
  const logs = async () => (await node.db.query("select count(*)::int as n from bot_logs where bot = $1", [BOT_ID])).rows[0].n as number;

  // Lines from before this node started, past the bot's limit.
  await node.db.query(`insert into bot_logs (bot, event_id, level, message, at) select $1, 0, 'log', 'old', now() from generate_series(1, $2)`,
    [BOT_ID, LOGS_PER_BOT + 50]);
  await send(1);
  assert.equal(await logs(), LOGS_PER_BOT, "the first event here trims");

  const step = Math.floor(LOGS_TRIM_EVERY / 4);
  await send(step);
  await send(step);
  await send(step);
  assert.equal(await logs(), LOGS_PER_BOT + 3 * step, "fewer than LOGS_TRIM_EVERY lines since: not trimmed");
  await send(step);
  assert.equal(await logs(), LOGS_PER_BOT, "LOGS_TRIM_EVERY lines since: trimmed");
  const newest = (await node.db.query("select message from bot_logs where bot = $1 order by id desc limit 1", [BOT_ID])).rows[0].message as string;
  assert.match(newest, /line/);
});
