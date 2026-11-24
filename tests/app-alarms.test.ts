// One-time alarms (ctx.schedule.at) end to end: two nodes over real Postgres and v8-exec, with Discord faked at its
// HTTP boundary. A bot sets alarms by a delay, a Date and an ISO string, with data; replaces and cancels them; sets
// many at once for both nodes' schedulers to race over; and sets one that comes due while no node runs.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { bundleBot, LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { CommandEvent } from "../src/types.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";

const BOT = `
  export const manifest = { commands: [{ name: "set", description: "Set alarms", options: [{ name: "how", description: "How", type: "string" }] }] };
  export default {
    async command(event, ctx) {
      const how = event.options.how;
      if (how === "forms") {
        await ctx.schedule.at("delay", 1500, { how: "delay" });
        await ctx.schedule.at("date", new Date(Date.now() + 1500), { how: "date" });
        await ctx.schedule.at("iso", new Date(Date.now() + 1500).toISOString(), { how: "iso", nested: { list: [1, 2] } });
        await ctx.schedule.at("replaced", 600000, { v: 1 });
        await ctx.schedule.at("replaced", 1500, { v: 2 });
        await ctx.schedule.at("cancelled", 1500);
        await ctx.schedule.cancel("cancelled");
        await ctx.schedule.at("fails", 1500);
      }
      if (how === "many") for (let i = 0; 30 > i; i++) await ctx.schedule.at("many" + i, 1500, { i });
      if (how === "late") await ctx.schedule.at("late", 1500, { why: "outage" });
      if (how === "past") {
        try { await ctx.schedule.at("past", new Date(Date.now() - 1000)); }
        catch (error) { ctx.log("refused: " + error.message); }
      }
      await ctx.reply("ok");
    },
    async schedule(event, ctx) {
      ctx.log(JSON.stringify(event));
      if (event.name === "fails") throw new Error("boom");
    },
  };
`;

test("alarms fire once, by every form of when, with their data, exactly once across racing nodes and late after an outage", { skip, timeout: 120_000 }, async () => {
  const rest = await new FakeRest().start();
  rest.handler = req => req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined;
  const keys = ed25519();
  const { pool } = await testDatabase();
  const objects = new MemoryObjectStore();
  const v8 = new LocalWorkerdExec();
  const nodes: BotsNode[] = [];
  after(async () => {
    for (const node of nodes) await node.crash().catch(() => {});
    v8.close();
    await rest.stop();
  });
  const start = async (name: string) => {
    const node = await createNode({
      node: name, database: pool(), dir: tempDir(), objects, port: 0, internalSecret: "test-secret", pool: v8,
      discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: false },
      camelRun: { url: "http://127.0.0.1:9", apiKey: "unused", configureCredits: false },
      // Polling often, as a busy cluster's other nodes would: they race the woken node for every alarm.
      schedulerTickMs: 50,
    });
    nodes.push(node);
    return node;
  };
  const a = await start("node-a");
  const b = await start("node-b");

  const { script, manifest } = await bundleBot({ "bot.ts": BOT }, "bot.ts", { pool: v8 });
  await a.directory.upsertBot({ id: "alarms", name: "alarms", description: "Sets alarms" });
  await a.directory.bind("alarms", GUILD, [CHANNEL]);
  await a.release("alarms", (await a.versions.create("alarms", script, manifest)).version);

  const command = (how: string): CommandEvent => ({
    kind: "command", bot: "alarms", guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "ana" }, at: Date.now(),
    name: "set", options: { how }, interaction: { id: snowflake(), token: `token-${snowflake()}` },
  });
  const set = async (node: BotsNode, how: string) => {
    const result = await node.dispatcher.dispatch(command(how));
    assert.ok(result.ran && result.outcome.ok, JSON.stringify(result));
    return result.outcome;
  };
  /** The schedule events run so far: what the bot saw, whether its handler succeeded, and where it ran. */
  const fired = async () => (await a.db.query(`
    select e.ok, e.node, l.message from bot_events e join bot_logs l on l.event_id = e.id where e.bot = 'alarms' and e.kind = 'schedule' order by e.id`)).rows
    .map(row => ({ ok: row.ok as boolean, node: row.node as string, event: JSON.parse(row.message) }));
  const waitFor = async (count: number) => {
    let seen: Awaited<ReturnType<typeof fired>> = [];
    for (const deadline = Date.now() + 15_000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 50))) {
      seen = await fired();
      if (seen.length >= count) return seen;
    }
    throw new Error(`${seen.length} of ${count} alarms fired`);
  };
  const pending = async () => (await a.db.query("select name from bot_schedules where bot = 'alarms' order by name")).rows.map(row => row.name);

  // Set through node B: a delay, a Date, an ISO string, a replaced alarm, a
  // cancelled one and one whose handler fails.
  const setAt = Date.now();
  await set(b, "forms");
  const setBy = Date.now();
  const forms = await waitFor(5);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  const all = await fired();
  assert.equal(all.length, 5, "each alarm fired once, the cancelled one not at all");
  assert.deepEqual(all.map(entry => entry.event.name).sort(), ["date", "delay", "fails", "iso", "replaced"]);
  const by = Object.fromEntries(forms.map(entry => [entry.event.name, entry]));
  assert.deepEqual(by.delay.event.data, { how: "delay" });
  assert.deepEqual(by.date.event.data, { how: "date" });
  assert.deepEqual(by.iso.event.data, { how: "iso", nested: { list: [1, 2] } });
  assert.deepEqual(by.replaced.event.data, { v: 2 });
  assert.equal(by.fails.event.data, undefined);
  for (const entry of forms) {
    const { event } = entry;
    assert.equal(event.once, true);
    assert.equal(event.kind, "schedule");
    assert.equal(event.claim, undefined, "the claim is the host's");
    // 1.5 s from when the bot set it, which is while its command ran, however long that took.
    assert.ok(event.scheduledAt >= setAt + 1_400 && event.scheduledAt <= setBy + 1_500, `${event.name} was set for ${event.scheduledAt - setAt} ms, ${setBy - setAt} ms after the command started`);
    assert.ok(event.firedAt >= event.scheduledAt && event.firedAt - event.scheduledAt < 1_000, `${event.name} fired ${event.firedAt - event.scheduledAt} ms late`);
  }
  // With WorkerdBotStore (BotShardDO), either live node may execute an alarm directly against the shared shard;
  // every alarm still fires exactly once across racing nodes.
  const firingNodes = [...new Set(forms.map(entry => entry.node))];
  assert.ok(firingNodes.length >= 1 && firingNodes.every(n => n === "node-a" || n === "node-b"), JSON.stringify(firingNodes));
  // A handler that fails is not run again; every alarm is gone once run.
  assert.equal(by.fails.ok, false);
  assert.deepEqual(await pending(), []);
  // A time that has passed is refused, to the bot.
  const refused = await set(a, "past");
  assert.match(refused.logs[0].message, /refused: An alarm's time is in the future/);

  // Thirty alarms due at once, both schedulers polling every 50 ms: each fires exactly once.
  await set(a, "many");
  await waitFor(35);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  const many = (await fired()).filter(entry => entry.event.name.startsWith("many"));
  assert.equal(many.length, 30);
  assert.deepEqual(many.map(entry => entry.event.data.i).sort((x, y) => x - y), Array.from({ length: 30 }, (_, i) => i));
  assert.deepEqual(await pending(), []);

  // Set, then every node goes down before it is due. A node started after its time fires it at once, late.
  await set(a, "late");
  await a.crash();
  await b.crash();
  await a.db.query("update nodes set expires_at = now() - interval '1 millisecond'");
  await new Promise(resolve => setTimeout(resolve, 2_500));
  const restarted = Date.now();
  await start("node-c");
  const [late] = (await waitFor(36)).slice(35);
  assert.equal(late.event.name, "late");
  assert.deepEqual(late.event.data, { why: "outage" });
  assert.equal(late.node, "node-c");
  assert.ok(late.event.firedAt >= restarted && late.event.firedAt - late.event.scheduledAt >= 900, "the event says it is late");
  assert.deepEqual(await pending(), []);
});
