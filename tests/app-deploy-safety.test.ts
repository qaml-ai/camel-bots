// Deploys never lose or repeat a bot's event (docs/operations/deploy-safety.md): a node drained (SIGTERM) or killed
// mid-handler, an event sent to a draining owner, a committed event retried, and two overlapping gateway sessions.
// Real Postgres, v8-exec and SQLite; Discord faked at its HTTP and gateway boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeGateway, FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const USER = { id: "300000000000000001", username: "ana" };
const APP_USER = "999000000000000001";

/**
 * `/tally add`: add one to the count, wait on the test's hold server (where a node can be stopped mid-handler), then
 * reply with the count. A mention does the same and replies to the message; an alarm posts it in the channel.
 */
const BOT = `
export const manifest = { commands: [{ name: "add", description: "Add one" }] };
async function add(ctx: any, id: string) {
  await ctx.sql.exec("create table if not exists tally (id integer primary key, value integer not null)");
  await ctx.sql.exec("insert into tally (id, value) values (1, 1) on conflict (id) do update set value = value + 1");
  await ctx.fetch(HOLD + "/" + id);
  const [row] = await ctx.sql.query("select value from tally where id = 1");
  return row.value;
}
export default {
  async command(event: any, ctx: any) { await ctx.reply("count " + await add(ctx, event.interaction.id)); },
  async message(event: any, ctx: any) { if (event.message.mentionsBot) await ctx.reply("count " + await add(ctx, event.message.id)); },
  async schedule(event: any, ctx: any) { await ctx.discord.send(CHANNEL_ID, "alarm count " + await add(ctx, "alarm-" + event.name)); },
};`;

/** Answers GET /<id> when the test releases it (or at once once `open`). */
async function holdServer() {
  const held = new Map<string, ServerResponse[]>();
  const seen: string[] = [];
  let open = false;
  const server = createServer((req, res) => {
    const id = req.url!.slice(1);
    seen.push(id);
    if (open) return res.end("ok");
    held.set(id, [...(held.get(id) ?? []), res]);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    release(id: string) { for (const res of held.get(id) ?? []) res.end("ok"); held.delete(id); },
    /** Only the latest request for `id` (an earlier one stays held, as on a node that died waiting). */
    releaseLatest(id: string) { held.get(id)?.pop()?.end("ok"); },
    openAll() { open = true; for (const id of [...held.keys()]) this.release(id); },
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); },
  };
}

/** Wait for an inbox row to be done. */
async function done(node: BotsNode, key: string) {
  for (let i = 0; i < 400; i++) {
    if ((await node.db.query("select done_at from event_inbox where key = $1", [key])).rows[0]?.done_at) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`${key} was not done`);
}

async function cluster() {
  const rest = await new FakeRest().start();
  const gateway = await new FakeGateway().start();
  const hold = await holdServer();
  rest.handler = req => {
    if (req.method === "GET" && req.path === "/gateway/bot") return { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } } };
    if (req.method === "GET" && req.path === "/users/@me") return { body: { id: APP_USER, username: "camel", bot: true } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    if (req.method === "POST" && req.path === `/channels/${CHANNEL}/messages`) return { body: { id: snowflake() } };
    return undefined;
  };
  const keys = ed25519();
  const objects = new MemoryObjectStore();
  const v8 = new V8Exec({ prespawn: 2 });
  const nodes: BotsNode[] = [];
  // Before anything that can fail: a server left listening keeps this file's process alive, and the run waits on it.
  after(async () => {
    hold.openAll();
    for (const node of nodes) await node.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), gateway.stop(), hold.close()]);
  });
  const { pool } = await testDatabase();
  const start = async (name: string, options: { gateway?: boolean; ttlMs?: number } = {}) => {
    const node = await createNode({
      node: name, database: pool(), dir: tempDir(), objects, port: 0, internalSecret: "test-secret", pool: v8,
      discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: options.gateway ? { totalShards: 1 } : false },
      camelRun: { url: "http://127.0.0.1:9", apiKey: "k", dailyUsd: 1, configureCredits: false },
      outbound: { allowHttp: true, allow: ["127.0.0.1/32"], timeoutMs: 60_000 },
      ownershipTtlMs: options.ttlMs ?? 30_000,
      inboxTickMs: 50,
      schedulerTickMs: 50,
    });
    nodes.push(node);
    return node;
  };
  const release = async (node: BotsNode) => {
    const { script, manifest } = await bundleBot({ "bot.ts": BOT.replace("HOLD", JSON.stringify(hold.url)).replace("CHANNEL_ID", JSON.stringify(CHANNEL)) }, "bot.ts", { pool: v8 });
    await node.directory.upsertBot({ id: "tally", name: "tally" });
    await node.directory.bind("tally", GUILD, [CHANNEL]);
    await node.release("tally", (await node.versions.create("tally", script, manifest)).version);
  };
  const command = () => ({
    id: snowflake(), application_id: APP, type: 2, token: `token-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER },
    data: { id: "600000000000000001", name: "tally", type: 1, options: [{ type: 1, name: "add", options: [] }] },
  });
  const post = async (node: BotsNode, interaction: object) => {
    const body = JSON.stringify(interaction);
    const response = await fetch(`${node.url}/interactions`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(keys.privateKey, body) }, body });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { type: 5 }, "deferred at once");
  };
  const replies = (token: string) => rest.find("PATCH", `/webhooks/${APP}/${token}/messages/@original`).map(request => request.body.content);
  /** The bot's events as recorded (one row per run), once there are `count` (they are recorded just after the reply). */
  const runs = async (node: BotsNode, count = 0) => {
    for (let i = 0; ; i++) {
      const { rows } = await node.db.query("select ok, node from bot_events where bot = 'tally' order by id");
      if (rows.length >= count || i >= 400) return rows;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const owner = async (node: BotsNode) => (await node.db.query("select node from bot_owners where bot = 'tally'")).rows[0]?.node ?? null;
  return { rest, gateway, hold, start, release, command, post, replies, runs, owner };
}

test("SIGTERM mid-handler: the drain finishes it; an event for the draining owner waits and runs on the next", { skip, timeout: 120_000 }, async () => {
  const c = await cluster();
  const a = await c.start("node-a");
  const b = await c.start("node-b");
  await c.release(a);

  // Node A takes the bot and is mid-handler when it gets SIGTERM.
  const first = c.command();
  await c.post(a, first);
  await until(() => c.hold.seen.includes(first.id), 15_000);
  assert.equal(await c.owner(a), "node-a");
  const draining = a.drain();

  // Meanwhile node B gets the bot's next command: its owner, draining, refuses it, and B retries.
  const second = c.command();
  await c.post(b, second);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(c.replies(second.token).length, 0, "not run (and not failed) while its owner drains");

  // A's handler finishes; A releases the bot and leaves; B takes it and runs the waiting command.
  c.hold.release(first.id);
  await draining;
  await until(() => c.hold.seen.includes(second.id), 15_000);
  c.hold.release(second.id);
  await until(() => c.replies(second.token).length === 1, 15_000);
  assert.deepEqual(c.replies(first.token), ["count 1"]);
  assert.deepEqual(c.replies(second.token), ["count 2"]);
  assert.deepEqual((await c.runs(b, 2)).map(run => [run.ok, run.node]), [[true, "node-a"], [true, "node-b"]], "each ran once");
  assert.equal(c.rest.find("PATCH", `/webhooks/${APP}/${second.token}/messages/@original`).filter(r => /went wrong/.test(r.body.content)).length, 0);
  // B's forward waited for A to let the bot go and ran it then, in one attempt: not a failed run left to the inbox's
  // backoff (2026-10-18's deploy: event_not_run "forwarding to … failed", then event_retry, for each such event).
  const { rows: [inbox] } = await b.db.query("select attempts from event_inbox where key like '%' || $1", [second.id]);
  assert.equal(inbox?.attempts, 1);
});

test("killed mid-handler: another node runs the event again once the dead node's heartbeat lapses, and it counts once", { skip, timeout: 120_000 }, async () => {
  const c = await cluster();
  const a = await c.start("node-a", { ttlMs: 1_500 });
  const b = await c.start("node-b", { ttlMs: 1_500 });
  await c.release(a);

  const command = c.command();
  await c.post(a, command);
  await until(() => c.hold.seen.includes(command.id), 15_000);
  // As if the process died (SIGKILL past stopTimeout): nothing more of A's reaches Postgres or Discord.
  await a.crash();
  // B's sweep finds the event's node dead, takes the bot (A's heartbeat lapsed) and runs the event from the start.
  await until(() => c.hold.seen.filter(id => id === command.id).length === 2, 15_000);
  c.hold.releaseLatest(command.id);
  await until(() => c.replies(command.token).length >= 1, 15_000);
  assert.equal(await c.owner(b), "node-b");
  assert.deepEqual((await c.runs(b, 1)).map(run => [run.ok, run.node]), [[true, "node-b"]]);
  // A's half-run handler wrote nothing that lasted: the count is 1, not 2.
  assert.ok(c.replies(command.token).includes("count 1"), `replies: ${c.replies(command.token)}`);
  // The reply and event record precede the inbox completion update.
  await done(b, `interaction:${command.id}`);
  const row = (await b.db.query("select attempts, done_at from event_inbox where key = $1", [`interaction:${command.id}`])).rows[0];
  assert.equal(row.attempts, 2);
  assert.ok(row.done_at);
});

test("an event retried after it committed (its node died before marking it done) does nothing the second time", { skip, timeout: 120_000 }, async () => {
  const c = await cluster();
  const a = await c.start("node-a");
  await c.release(a);

  const command = c.command();
  await c.post(a, command);
  const key = `interaction:${command.id}`;
  await until(() => c.hold.seen.includes(command.id), 15_000);
  const { events } = (await a.db.query("select events from event_inbox where key = $1", [key])).rows[0];
  c.hold.openAll();
  await until(() => c.replies(command.token).length === 1, 15_000);
  await done(a, key);
  // Done, it keeps only who its events went to: none of what they said.
  assert.deepEqual((await a.db.query("select events from event_inbox where key = $1", [key])).rows[0].events, [{ bot: "tally", kind: "command" }]);
  // As if the node had died between the commit and marking it done: let go and due, its events as they were.
  await a.db.query("update event_inbox set done_at = null, node = null, session = null, due_at = now(), events = $2 where key = $1", [key, JSON.stringify(events)]);
  await done(a, key);
  assert.deepEqual(c.replies(command.token), ["count 1"], "no second reply");
  assert.equal((await c.runs(a, 1)).length, 1, "the handler ran once");
  assert.equal(c.hold.seen.filter(id => id === command.id).length, 1);
});

test("a gateway restart: two overlapping sessions get the same message, and the bot runs it once", { skip, timeout: 120_000 }, async () => {
  const c = await cluster();
  const a = await c.start("node-a", { gateway: true });
  await c.gateway.until(() => c.gateway.sessions.size === 1);
  // The new gateway task starts before the old one stops: both sessions receive every event.
  const b = await c.start("node-b", { gateway: true });
  await c.gateway.until(() => c.gateway.sessions.size === 2);
  await c.release(a);
  c.hold.openAll();

  const mention = { id: snowflake(), channel_id: CHANNEL, guild_id: GUILD, author: USER, content: `<@${APP_USER}> add`, mentions: [{ id: APP_USER, username: "camel", bot: true }] };
  c.gateway.broadcast("MESSAGE_CREATE", mention);
  await until(() => c.rest.find("POST", `/channels/${CHANNEL}/messages`).length >= 1, 15_000);
  await a.drain();
  // The old task drained; a message after it reaches the new one alone.
  const later = { ...mention, id: snowflake() };
  c.gateway.broadcast("MESSAGE_CREATE", later);
  await until(() => c.rest.find("POST", `/channels/${CHANNEL}/messages`).length >= 2, 15_000);
  await new Promise(resolve => setTimeout(resolve, 300));
  const sent = c.rest.find("POST", `/channels/${CHANNEL}/messages`).map(request => request.body.content);
  assert.deepEqual(sent, ["count 1", "count 2"]);
  assert.equal((await c.runs(b, 2)).length, 2);
});


test("an event past its time is given up on, and an interaction's \"thinking…\" says it failed", { skip, timeout: 60_000 }, async () => {
  const c = await cluster();
  const a = await c.start("node-a");
  await c.release(a);
  const token = `token-${snowflake()}`;
  const event = { kind: "command", bot: "tally", guild: GUILD, channel: CHANNEL, user: { id: USER.id, name: "ana" }, at: Date.now(), name: "add", options: {}, interaction: { id: snowflake(), token } };
  // Let go by a node that kept failing to reach the owner, for longer than an interaction token lasts.
  await a.db.query("insert into event_inbox (key, events, attempts, created_at) values ($1, $2, 5, now() - interval '20 minutes')", [`interaction:${event.interaction.id}`, JSON.stringify([event])]);
  await done(a, `interaction:${event.interaction.id}`);
  // Given up on, it keeps its events for the day it's kept, to be looked into.
  const given = (await a.db.query("select dropped, events from event_inbox where key = $1", [`interaction:${event.interaction.id}`])).rows[0];
  assert.deepEqual([given.dropped, given.events[0].interaction.token], ["expired", token]);
  await until(() => c.replies(token).length === 1, 5_000);
  assert.match(c.replies(token)[0], /went wrong/);
  assert.equal((await c.runs(a)).length, 0, "not run");
});

test("an alarm whose owner is killed mid-handler runs again elsewhere, once, and is gone after", { skip, timeout: 120_000 }, async () => {
  const c = await cluster();
  const a = await c.start("node-a", { ttlMs: 1_500 });
  await c.release(a);
  await a.db.query("insert into bot_schedules (bot, name, source, next_at, fire_at) values ('tally', 'ring', 'alarm', now(), now())");
  await until(() => c.hold.seen.includes("alarm-ring"), 15_000);
  const claim = (await a.db.query("select claim, taken_at from bot_schedules where bot = 'tally' and name = 'ring'")).rows[0];
  assert.ok(claim.taken_at, "taken, not deleted, while its handler runs");
  await a.crash();
  // Only now another node: its inbox sweep reruns the alarm under the same claim, and its scheduler claims it no more.
  const b = await c.start("node-b", { ttlMs: 1_500 });
  await until(() => c.hold.seen.filter(id => id === "alarm-ring").length === 2, 15_000);
  c.hold.releaseLatest("alarm-ring");
  await until(() => c.rest.find("POST", `/channels/${CHANNEL}/messages`).length === 1, 15_000);
  assert.equal(c.rest.find("POST", `/channels/${CHANNEL}/messages`)[0]!.body.content, "alarm count 1");
  assert.deepEqual((await c.runs(b, 1)).map(run => [run.ok, run.node]), [[true, "node-b"]]);
  await done(b, `alarm:${claim.claim}`);
  assert.equal((await b.db.query("select 1 from bot_schedules where bot = 'tally' and name = 'ring'")).rows.length, 0, "deleted once run");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(c.hold.seen.filter(id => id === "alarm-ring").length, 2, "not claimed again");
});
