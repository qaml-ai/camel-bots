// A failed alarm is kept when it failed on the platform's side (Schedules.retry, alarmRetried): the deploy of
// 2026-11-09 changed bot_schedules' key under running nodes, every ctx.schedule.at failed for three minutes, and each
// alarm chain that set its next alarm in its handler ended there. Over real Postgres and v8-exec.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { alarmRetried } from "../src/app/dispatcher.ts";
import { SCHEDULE_LIMITS, Schedules, checkName, scheduleData } from "../src/app/schedules.ts";
import { HostError } from "../src/discord/manage.ts";
import { postgresError } from "../src/db.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { CommandEvent, ScheduleEvent } from "../src/types.ts";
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
      if (event.name === "nul") await ctx.schedule.at("bad\\0name", 1000);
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
  // What a value can cause is the caller's, not ours: data exceptions (22) and integrity violations (23).
  assert.equal(postgresError(Object.assign(new Error("unsupported Unicode escape sequence"), { code: "22P05", severity: "ERROR" })), false);
  assert.equal(postgresError(Object.assign(new Error("invalid byte sequence for encoding"), { code: "22021", severity: "ERROR" })), false);
  assert.equal(postgresError(Object.assign(new Error("violates check constraint"), { code: "23514", severity: "ERROR" })), false);
  assert.equal(postgresError(Object.assign(new Error("deadlock detected"), { code: "40P01", severity: "ERROR" })), true);
  assert.equal(postgresError(Object.assign(new Error("could not extend file"), { code: "53100", severity: "ERROR" })), true);
});

test("a NUL in a schedule's name or data is refused to the bot, before Postgres sees it", () => {
  assert.throws(() => checkName("bad\0name"), (error: Error) => error instanceof HostError && error.message === "A schedule's name can't hold a NUL character (\\u0000)");
  for (const data of ["a\0b", { text: "a\0b" }, { list: [{ deep: "\0" }] }, { "key\0": 1 }]) {
    assert.throws(() => scheduleData(data), (error: Error) => error instanceof HostError && error.message === "A schedule's data can't hold a NUL character (\\u0000): take it out of its text", JSON.stringify(data));
  }
  // The six characters backslash-u-0000 are text like any other.
  assert.equal(scheduleData({ text: "\\u0000" }), '{"text":"\\\\u0000"}');
  assert.equal(scheduleData({ guild: "1", n: 2 }), '{"guild":"1","n":2}');
  checkName("restock:1");
});

test("keeping a failed alarm asks again when the connection is lost, and counts claims as runs", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const alarm = async (name: string, attempts: number) => {
    await db.query("insert into bot_schedules (bot, name, source, next_at, fire_at, claim, attempts, taken_at) values ('b', $1, 'alarm', now() + interval '1 hour', now(), $2, $3, now())", [name, `claim-${name}`, attempts]);
    return { kind: "schedule", bot: "b", name, once: true, claim: `claim-${name}`, guild: null, channel: null, user: null, at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now() } as ScheduleEvent;
  };
  const row = async (name: string) => (await db.query("select claim, taken_at, attempts, next_at from bot_schedules where bot = 'b' and name = $1", [name])).rows[0];
  /** A pool whose next `failures` statements lose their connection before reaching Postgres. */
  const flaky = (failures: number) => {
    const seen = { calls: 0 };
    const query = (...args: unknown[]) => ++seen.calls <= failures ? Promise.reject(new Error("Connection terminated unexpectedly")) : (db.query as any)(...args);
    return { schedules: new Schedules({ query } as any), seen };
  };

  // The first try loses its connection: asked again, and the alarm is kept, not left taken for an hour.
  const lost = flaky(1);
  assert.equal(await lost.schedules.retry(await alarm("lost", 1)), true);
  assert.equal(lost.seen.calls, 2);
  const kept = await row("lost");
  assert.equal(kept.claim, null);
  assert.equal(kept.taken_at, null);
  const wait = kept.next_at.getTime() - Date.now();
  assert.ok(wait > SCHEDULE_LIMITS.alarmRetryMs - 10_000 && wait <= SCHEDULE_LIMITS.alarmRetryMs + 1_000, `it waits ${wait} ms`);

  // Postgres stays away past the tries: the failure is the caller's to log, and the row is as it was.
  const down = flaky(10);
  await assert.rejects(down.schedules.retry(await alarm("down", 1)), /Connection terminated/);
  assert.equal(down.seen.calls, 3);
  assert.equal((await row("down")).claim, "claim-down");

  // Dropping it loses its connection once too: dropped and recorded once.
  const last = flaky(0);
  const event = await alarm("last", SCHEDULE_LIMITS.alarmRetries);
  let calls = 0;
  const once = new Schedules({ query: (...args: unknown[]) => ++calls === 2 ? Promise.reject(new Error("Connection terminated unexpectedly")) : (db.query as any)(...args) } as any);
  assert.equal(await once.retry(event), false);
  assert.equal(calls, 3);
  assert.equal(await row("last"), undefined);
  assert.equal(await last.schedules.retry(event), false, "again: nothing is there");
  assert.deepEqual((await db.query("select detail->>'name' as name, (detail->>'attempts')::int as attempts, (detail->>'failed')::boolean as failed from ops_events where kind = 'alarm_dropped'")).rows,
    [{ name: "last", attempts: SCHEDULE_LIMITS.alarmRetries, failed: true }]);

  // `attempts` counts claims: two claims whose lease lapsed before this run leave it 2 of the 5, and the wait is the third's.
  const leased = new Schedules(db);
  assert.equal(await leased.retry(await alarm("leased", 3)), true);
  const third = (await row("leased")).next_at.getTime() - Date.now();
  assert.ok(third > 4 * SCHEDULE_LIMITS.alarmRetryMs - 10_000 && third <= 4 * SCHEDULE_LIMITS.alarmRetryMs + 1_000, `it waits ${third} ms`);
  // One replaced or cancelled meanwhile is not this claim's: nothing happens.
  assert.equal(await leased.retry({ ...(await alarm("other", 1)), claim: "another-claim" }), false);
  assert.equal((await row("other")).claim, "claim-other");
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

  // The bot's own bad value (a NUL in a name) in a host call: refused to the bot, never Postgres's error, no retry.
  await set("nul");
  const [nul] = await waitForRuns("nul", 1);
  assert.equal(nul.ok, false);
  assert.equal(nul.reason, "code");
  assert.match(nul.error, /A schedule's name can't hold a NUL character/);
  assert.equal(await settled("nul"), undefined);
  assert.equal((await db.query("select count(*)::int as n from bot_schedules where bot = 'chain'")).rows[0].n, 0);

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
