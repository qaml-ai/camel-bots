// A failed alarm is kept when it failed on the platform's side (Schedules.retry, alarmRetried): the deploy of
// 2026-11-09 changed bot_schedules' key under running nodes, every ctx.schedule.at failed for three minutes, and each
// alarm chain that set its next alarm in its handler ended there. Over real Postgres and v8-exec.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { alarmRetried } from "../src/app/dispatcher.ts";
import { SCHEDULE_LIMITS } from "../src/app/schedules.ts";
import { postgresError } from "../src/db.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { CommandEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";

// "tick" is a chain: its handler sets the next one. "boom" fails in the bot's own code.
const BOT = `
  export const manifest = { commands: [{ name: "set", description: "Set alarms", options: [{ name: "name", description: "Which", type: "string" }] }] };
  export default {
    async command(event, ctx) {
      await ctx.schedule.at(event.options.name, 1000, { n: 1 });
      await ctx.reply("ok");
    },
    async schedule(event, ctx) {
      ctx.log(JSON.stringify(event));
      if (event.name === "boom") throw new Error("boom");
      await ctx.schedule.at(event.name, 600000, { n: event.data.n + 1 });
    },
  };
`;

test("which failed alarms fire again", () => {
  const failed = (fields: object) => ({ ok: false, wallMs: 1, logs: [], ...fields });
  assert.equal(alarmRetried(failed({ reason: "host" })), true);
  assert.equal(alarmRetried(failed({ reason: "code", platform: true })), true);
  for (const reason of ["code", "cpu", "wall", "memory"]) assert.equal(alarmRetried(failed({ reason })), false, reason);
  assert.equal(alarmRetried({ ok: true, wallMs: 1, logs: [] }), false);
  // Postgres's own errors carry a SQLSTATE and a severity; a bot's SQLite error and a refused connection don't.
  assert.equal(postgresError(Object.assign(new Error("there is no unique or exclusion constraint"), { code: "42P10", severity: "ERROR" })), true);
  assert.equal(postgresError(Object.assign(new Error("no such table"), { code: "ERR_SQLITE_ERROR" })), false);
  assert.equal(postgresError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })), false);
  assert.equal(postgresError(new Error("boom")), false);
});

test("an alarm whose handler failed on the platform's side is kept and fires again; the bot's own failure deletes it", { skip, timeout: 120_000 }, async () => {
  const rest = await new FakeRest().start();
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const keys = ed25519();
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 2 });
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await rest.stop();
  });
  node = await createNode({
    node: "node-a", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false },
    schedulerTickMs: 50,
  });
  const { db } = node;
  const { script, manifest } = await bundleBot({ "bot.ts": BOT }, "bot.ts", { pool: v8 });
  await node.directory.upsertBot({ id: "chain", name: "chain", description: "Sets alarms" });
  await node.directory.bind("chain", GUILD, [CHANNEL]);
  await node.release("chain", (await node.versions.create("chain", script, manifest)).version);

  const set = async (name: string) => {
    const command: CommandEvent = {
      kind: "command", bot: "chain", guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
      name: "set", options: { name }, interaction: { id: snowflake(), token: `token-${snowflake()}` },
    };
    const result = await node!.dispatcher.dispatch(command);
    assert.ok(result.ran && result.outcome.ok, JSON.stringify(result));
  };
  const runs = async (name: string) => (await db.query("select ok, reason, error from bot_events where bot = 'chain' and kind = 'schedule' and name = $1 order by id", [name])).rows;
  const waitForRuns = async (name: string, count: number) => {
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 50))) {
      const seen = await runs(name);
      if (seen.length >= count) return seen;
    }
    throw new Error(`${(await runs(name)).length} of ${count} runs of ${name}`);
  };
  const alarm = async (name: string) => (await db.query("select attempts, claim, taken_at, data, next_at, fire_at from bot_schedules where bot = 'chain' and name = $1", [name])).rows[0];
  const settled = async (name: string) => {
    for (const deadline = Date.now() + 5_000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 25))) {
      const row = await alarm(name);
      if (!row || (row.claim === null && row.taken_at === null)) return row;
    }
    throw new Error(`${name} is still claimed`);
  };

  // The bot's own failure: run once, deleted, as before.
  await set("boom");
  const [boom] = await waitForRuns("boom", 1);
  assert.equal(boom.ok, false);
  assert.equal(boom.reason, "code");
  assert.equal(await settled("boom"), undefined);

  // The incident: the key the nodes' upsert names is gone while the alarm's handler sets the next one.
  await set("tick");
  await db.query("alter table bot_schedules drop constraint bot_schedules_pkey");
  const [first] = await waitForRuns("tick", 1);
  assert.equal(first.ok, false);
  assert.match(first.error, /ON CONFLICT/);
  const kept = await settled("tick");
  assert.ok(kept, "the alarm is still there");
  assert.equal(kept.attempts, 1);
  assert.deepEqual(kept.data, { n: 1 }, "with the data it was set with");
  const wait = kept.next_at.getTime() - Date.now();
  assert.ok(wait > SCHEDULE_LIMITS.alarmRetryMs - 10_000 && wait <= SCHEDULE_LIMITS.alarmRetryMs, `it waits ${wait} ms`);

  // Still broken at its next try: kept again, twice as long.
  await db.query("update bot_schedules set next_at = now() where bot = 'chain' and name = 'tick'");
  await waitForRuns("tick", 2);
  const again = await settled("tick");
  assert.equal(again.attempts, 2);
  const longer = again.next_at.getTime() - Date.now();
  assert.ok(longer > 2 * SCHEDULE_LIMITS.alarmRetryMs - 10_000 && longer <= 2 * SCHEDULE_LIMITS.alarmRetryMs, `it waits ${longer} ms`);

  // Mended: the same alarm runs, and the chain goes on.
  await db.query("alter table bot_schedules add primary key (bot, guild_key, name)");
  await db.query("update bot_schedules set next_at = now() where bot = 'chain' and name = 'tick'");
  const third = (await waitForRuns("tick", 3))[2];
  assert.equal(third.ok, true, third.error);
  for (const deadline = Date.now() + 5_000; Date.now() < deadline && (await alarm("tick"))?.data?.n !== 2; await new Promise(resolve => setTimeout(resolve, 25)));
  const next = await alarm("tick");
  assert.deepEqual(next.data, { n: 2 }, "its handler set the next one");
  assert.equal(next.attempts, 0);

  // Broken for good: after alarmRetries runs it is dropped, and said so.
  await db.query("alter table bot_schedules drop constraint bot_schedules_pkey");
  await db.query("update bot_schedules set next_at = now(), attempts = $1 where bot = 'chain' and name = 'tick'", [SCHEDULE_LIMITS.alarmRetries - 1]);
  await waitForRuns("tick", 4);
  assert.equal(await settled("tick"), undefined);
  const { rows: dropped } = await db.query("select detail from ops_events where kind = 'alarm_dropped' and subject = 'chain'");
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].detail.name, "tick");
  assert.equal(dropped[0].detail.attempts, SCHEDULE_LIMITS.alarmRetries);
  assert.equal(dropped[0].detail.failed, true);
  await db.query("alter table bot_schedules add primary key (bot, guild_key, name)");
});
