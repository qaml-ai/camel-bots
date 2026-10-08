// Milestone 1 end to end: two nodes over real Postgres, v8-exec and SQLite, with Discord faked at its HTTP and gateway
// boundary and camelRun faked at its HTTP API. The counter bot (examples/counter-bot) takes a slash command, a button
// (sent to the node that does not own it, which forwards it), a mention answered by ctx.ai and its daily schedule; then
// its owner dies and the next event, sent to the other node, finds the count where it was.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeGateway, FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const USER = { id: "300000000000000001", username: "ana", global_name: "Ana" };
const APP_USER = "999000000000000001";

/** camelRun's stateless runs, answering every run at once. */
async function fakeCamelRun() {
  const runs: any[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method === "POST" && req.url === "/v1/runs") {
      runs.push({ body: JSON.parse(body), headers: req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ id: `run_${runs.length}`, status: "completed", text: "Counting is my favorite thing!", error: null, usage: { costUsd: 0.002 } }));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { runs, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

test("the counter bot end to end on two nodes, surviving its owner's death", { skip, timeout: 120_000 }, async () => {
  const rest = await new FakeRest().start();
  const gateway = await new FakeGateway().start();
  const camelRun = await fakeCamelRun();
  rest.handler = req => {
    if (req.method === "GET" && req.path === "/gateway/bot") return { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const keys = ed25519();
  const { pool } = await testDatabase();
  const objects = new MemoryObjectStore();
  const v8 = new V8Exec({ prespawn: 2 });
  const nodes: BotsNode[] = [];
  after(async () => {
    for (const node of nodes) await node.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), gateway.stop(), camelRun.close()]);
  });
  const dirs = new Map<string, string>();
  const start = async (name: string, withGateway: boolean) => {
    dirs.set(name, tempDir());
    const node = await createNode({
      node: name, database: pool(), dir: dirs.get(name)!, objects, port: 0, internalSecret: "test-secret", pool: v8,
      discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: withGateway ? { totalShards: 1 } : false },
      camelRun: { url: camelRun.url, apiKey: "camelrun-key", dailyUsd: 1 },
      schedulerTickMs: 50,
    });
    nodes.push(node);
    return node;
  };
  const a = await start("node-a", true);
  const b = await start("node-b", false);
  await gateway.until(() => gateway.sessions.size === 1);

  // Release the example as it is in the repository.
  const files = Object.fromEntries(["bot.ts"].map(file => [file, readFileSync(new URL(`../examples/counter-bot/${file}`, import.meta.url), "utf8")]));
  const { script, manifest } = await bundleBot(files, "bot.ts", { pool: v8 });
  // Both nodes read the Postgres directory.
  await a.directory.upsertBot({ id: "counter", name: "counter", description: "Counts" });
  await b.directory.bind("counter", GUILD, [CHANNEL]);
  const version = await a.versions.create("counter", script, manifest);
  await a.release("counter", version.version);
  const registered = rest.find("POST", `/applications/${APP}/guilds/${GUILD}/commands`);
  assert.deepEqual(registered.at(-1)!.body.options.map((option: { name: string }) => option.name), ["add", "show"]);

  const post = async (node: BotsNode, interaction: object) => {
    const body = JSON.stringify(interaction);
    const response = await fetch(`${node.url}/interactions`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(keys.privateKey, body) }, body });
    assert.equal(response.status, 200);
    return response.json();
  };
  const command = (sub: string, options: object[] = []) => ({
    id: snowflake(), application_id: APP, type: 2, token: `token-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER },
    data: { id: "600000000000000001", name: "counter", type: 1, options: [{ type: 1, name: sub, options }] },
  });
  const edits = (token: string) => rest.find("PATCH", `/webhooks/${APP}/${token}/messages/@original`);
  // Recorded just after the reply goes out: wait for `count` of them.
  const events = async (count: number) => {
    for (let i = 0; i < 200; i++) {
      const { rows } = await a.db.query("select kind, ok, reason, node from bot_events where bot = 'counter' order by id");
      if (rows.length >= count) return rows;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`fewer than ${count} events were recorded`);
  };

  // A slash command: deferred, then the reply replaces "thinking…", with the button.
  const add = command("add", [{ name: "amount", type: 4, value: 2 }]);
  assert.deepEqual(await post(a, add), { type: 5 });
  await until(() => edits(add.token).length === 1, 15_000);
  const reply = edits(add.token)[0].body;
  assert.equal(reply.content, "The count is **2**.");
  assert.equal(reply.components[0].components[0].custom_id, "b:counter:add-one");

  // The button, sent to node B: node A owns the bot, so B forwards the event to it.
  const click = {
    id: snowflake(), application_id: APP, type: 3, token: `token-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER },
    message: { id: snowflake() }, data: { custom_id: "b:counter:add-one", component_type: 2 },
  };
  assert.deepEqual(await post(b, click), { type: 6 });
  await until(() => edits(click.token).length === 1, 15_000);
  assert.equal(edits(click.token)[0].body.content, "The count is **3**.");
  assert.deepEqual((await events(2)).map(event => event.node), ["node-a", "node-a"]);

  // A mention, through node A's gateway shard: the reply is ctx.ai's.
  // To the session wherever it is: on a busy runner a heartbeat ack can come late (they are 50 ms apart here), and the
  // shard then resumes on a new connection; a dispatch on the old one would be lost. A missed ack is made to happen
  // here, so the mention comes after a resume every time.
  const session = [...gateway.sessions.keys()][0];
  const connections = gateway.connections.length;
  gateway.ackHeartbeats = false;
  await gateway.until(() => gateway.connections.length > connections);
  gateway.ackHeartbeats = true;
  const mention = { id: snowflake(), channel_id: CHANNEL, guild_id: GUILD, author: USER, content: `<@${APP_USER}> how high can you count?`, mentions: [{ id: APP_USER, username: "camel", bot: true }] };
  gateway.dispatchTo(session, "MESSAGE_CREATE", mention);
  await until(() => rest.find("POST", `/channels/${CHANNEL}/messages`).length === 1, 15_000);
  const answered = rest.find("POST", `/channels/${CHANNEL}/messages`)[0].body;
  assert.equal(answered.content, "Counting is my favorite thing!");
  assert.equal(answered.message_reference.message_id, mention.id);
  assert.ok(gateway.connections.at(-1)!.received.some(payload => payload.op === 6), "the shard resumed");
  assert.equal(camelRun.runs.length, 1);
  assert.equal(camelRun.runs[0].headers.authorization, "Bearer camelrun-key");
  assert.equal(camelRun.runs[0].body.codeMode, false);
  assert.match(camelRun.runs[0].body.input, /ana says: .* how high can you count\?/i);
  assert.match(camelRun.runs[0].body.systemPrompt, /now 3/);
  assert.deepEqual((await a.db.query("select usd from bot_ai_spend where bot = 'counter'")).rows.map(row => Number(row.usd)), [0.002]);

  // The daily schedule, made due now: whichever node's scheduler claims it, it runs once, on the owner.
  await a.db.query("update bot_schedules set next_at = now() where bot = 'counter' and name = 'daily'");
  await until(() => rest.find("POST", `/channels/${CHANNEL}/messages`).length === 2, 15_000);
  assert.equal(rest.find("POST", `/channels/${CHANNEL}/messages`)[1].body.content, "Daily count: **3**.");
  const next = (await a.db.query("select next_at from bot_schedules where bot = 'counter' and name = 'daily'")).rows[0].next_at as Date;
  assert.ok(next.getTime() > Date.now() && next.getUTCHours() === 9 && next.getUTCMinutes() === 0);

  // A preview database on node A, destroyed from node B: B forwards the destroy to A, which deletes its file too.
  const store = "counter--preview-0";
  const previewed = await a.dispatcher.preview({ bot: "counter", store, script, manifest, event: { kind: "command", bot: "counter", guild: GUILD, channel: CHANNEL, user: { id: USER.id, name: "ana" }, at: Date.now(), name: "add", options: { amount: 2 }, interaction: { id: snowflake(), token: "preview" } } });
  assert.ok(previewed.outcome.ok, JSON.stringify(previewed));
  const owned = async () => (await a.db.query("select node from bot_owners where bot = $1", [store])).rows.map(row => row.node);
  assert.deepEqual(await owned(), ["node-a"]);
  assert.ok(existsSync(join(dirs.get("node-a")!, `${store}.sqlite`)));
  await b.dispatcher.destroy(store);
  assert.deepEqual(await owned(), []);
  assert.equal((await a.db.query("select count(*)::int as n from bot_log where bot = $1", [store])).rows[0].n, 0);
  assert.ok(!existsSync(join(dirs.get("node-a")!, `${store}.sqlite`)));

  // Node A dies holding the bot (its heartbeat lapses, as it would after its TTL). Node B takes the next event and
  // restores the bot's database from the log: nothing is lost.
  await a.crash();
  await a.db.query("update nodes set expires_at = now() - interval '1 millisecond' where node = 'node-a'");
  const later = command("add", [{ name: "amount", type: 4, value: 1 }]);
  assert.deepEqual(await post(b, later), { type: 5 });
  await until(() => edits(later.token).length === 1, 15_000);
  assert.equal(edits(later.token)[0].body.content, "The count is **4**.");

  const recorded = await events(5);
  assert.deepEqual(recorded.map(event => [event.kind, event.ok, event.node]), [
    ["command", true, "node-a"], ["interaction", true, "node-a"], ["message", true, "node-a"], ["schedule", true, "node-a"], ["command", true, "node-b"],
  ]);
  const show = command("show");
  await post(b, show);
  await until(() => edits(show.token).length === 1, 15_000);
  assert.equal(edits(show.token)[0].body.content, "The count is **4**.");
});
