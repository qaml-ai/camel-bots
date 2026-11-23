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
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { APP_NOT_READY, CommandRegistrar, DiscordApps, DiscordRest, LocalTokenVault, moveBot } from "../src/discord/index.ts";
import { BUNDLE_LIMITS, bundleBot, LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeApps, FakeGateway, FakeRest, ed25519, signRequest, snowflake, until } from "./discord/fakes.ts";
import { INTERNAL_SECRET_HEADER } from "../src/app/dispatcher.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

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

test("the counter bot end to end on two nodes, surviving its owner's death", { skip, timeout: 120_000 }, async t => {
  const rest = await new FakeRest().start();
  const gateway = await new FakeGateway().start();
  const camelRun = await fakeCamelRun();
  rest.handler = req => {
    if (req.method === "GET" && req.path === "/gateway/bot") return { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const keys = ed25519();
  const objects = new MemoryObjectStore();
  const v8 = new LocalWorkerdExec();
  const nodes: BotsNode[] = [];
  // Before anything that can fail: a server left listening keeps this file's process alive, and the run waits on it.
  after(async () => {
    for (const node of nodes) await node.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), gateway.stop(), camelRun.close()]);
  });
  const { pool } = await testDatabase();
  const dirs = new Map<string, string>();
  const start = async (name: string, withGateway: boolean) => {
    dirs.set(name, tempDir());
    const node = await createNode({
      node: name, database: pool(), dir: dirs.get(name)!, objects, port: 0, internalSecret: "test-secret", pool: v8,
      discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: withGateway ? { totalShards: 1 } : false },
      camelRun: { url: camelRun.url, apiKey: "camelrun-key", dailyUsd: 1, configureCredits: false },
      schedulerTickMs: 50,
    });
    nodes.push(node);
    return node;
  };
  const a = await start("node-a", true);
  const b = await start("node-b", false);
  // Node A's shard (the shared app's token), once it has handled READY: its heartbeats carry a sequence from then on, and
  // it only ever resumes this session. Before that, on a busy runner, an ack read late has it identify again on a new
  // session, 5 s on (identifies are spaced), and the first session is dead.
  const shard = () => gateway.connections.find(c => gateway.sessionOf(c) !== undefined
    && c.received.some(p => (p.op === 2 || p.op === 6) && p.d.token === "bot-token") && c.received.some(p => p.op === 1 && p.d !== null));
  await gateway.until(() => shard() !== undefined, 15_000);
  const session = gateway.sessionOf(shard()!)!;

  // Only an authenticated internal preview can buffer more than the public 1 MiB allowance.
  const oversized = async (path: string, bytes: number, secret?: string) => {
    const response = await fetch(`${a.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(secret ? { [INTERNAL_SECRET_HEADER]: secret } : {}) },
      body: Buffer.alloc(bytes, " "),
    });
    assert.equal(response.status, 413, `${path}: oversized body with ${secret ? "a supplied" : "no"} internal secret`);
    assert.equal(await response.text(), "too large");
  };
  await oversized("/internal/preview", (1 << 20) + 1);
  await oversized("/internal/preview", (1 << 20) + 1, "wrong-secret");
  await oversized("/internal/preview", 6 * BUNDLE_LIMITS.scriptBytes + (1 << 20) + 1, "test-secret");
  await oversized("/api/bots/counter/preview", (1 << 20) + 1, "test-secret");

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
    for (let i = 0; i < 600; i++) {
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
  // Each event is recorded just after its reply: waited for before the next, so bot_events is in the order they ran.
  await events(1);

  // The button, sent to node B: node A owns the bot, so B forwards the event to it.
  const ingressChoice = t.mock.method(b.directory, "recordChoice");
  const forwardedChoice = t.mock.method(a.directory, "recordChoice");
  const click = {
    id: snowflake(), application_id: APP, type: 3, token: `token-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER },
    message: { id: snowflake() }, data: { custom_id: "b:counter:add-one", component_type: 2 },
  };
  assert.deepEqual(await post(b, click), { type: 6 });
  // A read of its data asked of node B runs on A; a statement's own error comes back as itself, not as a failed forward.
  assert.ok((await b.dispatcher.previewQuery({ store: "counter", sql: "select count(*) as n from sqlite_master" })).columns.includes("n"));
  await assert.rejects(b.dispatcher.previewQuery({ store: "counter", sql: "select nope from sqlite_master" }), (error: Error) => /^no such column: nope/.test(error.message));
  // With a deadline (a live bot's tables, read for check: Bots.liveMissing) it reads as background work, or never
  // begins once the deadline has passed.
  assert.deepEqual((await b.dispatcher.previewQuery({ store: "counter", sql: "select 1 as one", deadline: Date.now() + 5_000 })).rows, [[1]]);
  await assert.rejects(b.dispatcher.previewQuery({ store: "counter", sql: "select 1", deadline: Date.now() - 1 }), /expired while waiting/);
  await until(() => edits(click.token).length === 1, 15_000);
  assert.equal(edits(click.token)[0].body.content, "The count is **3**.");
  assert.deepEqual((await events(2)).map(event => event.node), ["node-a", "node-a"]);

  assert.equal(ingressChoice.mock.callCount(), 1);
  assert.equal(forwardedChoice.mock.callCount(), 0);

  // A mention, through node A's gateway shard: the reply is ctx.ai's.
  // To its session wherever it is: on a busy runner a heartbeat ack can come late (they are 50 ms apart here), and the
  // shard then resumes on a new connection; a dispatch on the old one would be lost. A missed ack is made to happen
  // here, so the mention comes after a resume every time.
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
  await events(3);

  // The daily schedule, made due now: whichever node's scheduler claims it, it runs once, on the owner.
  await a.db.query("update bot_schedules set next_at = now() where bot = 'counter' and name = 'daily'");
  await until(() => rest.find("POST", `/channels/${CHANNEL}/messages`).length === 2, 15_000);
  assert.equal(rest.find("POST", `/channels/${CHANNEL}/messages`)[1].body.content, "Daily count: **3**.");
  const next = (await a.db.query("select next_at from bot_schedules where bot = 'counter' and name = 'daily'")).rows[0].next_at as Date;
  assert.ok(next.getTime() > Date.now() && next.getUTCHours() === 9 && next.getUTCMinutes() === 0);
  // Recorded before node A dies, which would take an unrecorded one with it.
  await events(4);

  // A preview database on node A, destroyed from node B: B forwards the destroy to A, which deletes its file too.
  const store = "counter--preview-0";
  // #589/#628: the first preview claims its database locally; the next node must forward the entire
  // script. A legal large bundle, including JSON escaping, must fit that internal HTTP request.
  const largeScript = script + "\n/*" + "\t".repeat(640 * 1024 - Buffer.byteLength(script) - 5) + "*/";
  const previewRequest = { bot: "counter", store, script: largeScript, manifest, event: { kind: "command" as const, bot: "counter", guild: GUILD, channel: CHANNEL, user: { id: USER.id, name: "ana" }, at: Date.now(), name: "add", options: { amount: 2 }, interaction: { id: snowflake(), token: "preview" } } };
  const previewed = await a.dispatcher.preview(previewRequest);
  assert.ok(previewed.outcome.ok, JSON.stringify(previewed));
  const forwardedPreview = await b.dispatcher.preview(previewRequest);
  assert.ok(forwardedPreview.outcome.ok, JSON.stringify(forwardedPreview));
  const previewData = await b.dispatcher.previewQuery({ store, sql: "select * from counter" });
  assert.deepEqual(previewData.rows, [[1, 4]], "both previews incremented the same test database");
  // A forwarded preview carries its script's source map: the owner node's error names the bot's file and line.
  const failing = await bundleBot({
    "bot.ts": `import { add } from "./lib/add.ts";\nexport const manifest = {};\nexport default { async command() { add(); } };\n`,
    "lib/add.ts": `export function add() {\n  throw new Error("cannot add");\n}\n`,
  }, "bot.ts", { pool: v8 });
  const failed = await b.dispatcher.preview({ ...previewRequest, script: failing.script, sourceMap: failing.sourceMap });
  assert.match(failed.outcome.error ?? "", /^Error: cannot add\n {4}at add \(lib\/add\.ts:2\)\n {4}at (?:Object\.)?command \(bot\.ts:3\)/, JSON.stringify(failed.outcome));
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

// Bring your own Discord app: the counter moves to its owner's own application. Connecting it points the app's
// interactions endpoint at the node (the fake Discord PINGs it, as Discord does); its commands become the app's global
// commands; a command and a button come to /interactions/<app> and are answered through that app's webhooks; a mention
// comes through the app's own gateway connection and is answered with its token; the schedule's post goes out with it; and once Discord stops accepting that token, the app needs a new one.
test("the counter bot under its own Discord app", { skip, timeout: 120_000 }, async () => {
  const rest = await new FakeRest().start();
  const gateway = await new FakeGateway().start();
  const camelRun = await fakeCamelRun();
  const apps = new FakeApps();
  apps.pingEndpoint = true;
  rest.handler = req => {
    if (req.method === "GET" && req.path === "/gateway/bot") return { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } } };
    if (req.method === "GET" && /\/guilds\/\d+\/commands$/.test(req.path)) return { body: [] };
    return apps.handle(req);
  };
  const v8 = new LocalWorkerdExec();
  const nodes: BotsNode[] = [];
  after(async () => {
    for (const node of nodes) await node.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), gateway.stop(), camelRun.close()]);
  });
  const { pool } = await testDatabase();
  const vault = new LocalTokenVault(randomBytes(32));
  const node = await createNode({
    node: "byo-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: { totalShards: 1 } },
    camelRun: { url: camelRun.url, apiKey: "camelrun-key", dailyUsd: 1, configureCredits: false },
    appGateways: { intervalMs: 50, identifyIntervalMs: 0 },
    web: { publicUrl: "https://bots.example.com", clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters" },
    apps: { vault },
    schedulerTickMs: 50,
  });
  nodes.push(node);

  // The owner connects their app. Discord checks the endpoint with a signed PING, which the node answers.
  await node.db.query("insert into users (id, name) values ($1, 'Ana')", [USER.id]);
  const own = apps.add({ owner: USER.id, username: "Counter Deluxe" });
  const connector = new DiscordApps({ db: node.db, vault, publicUrl: node.url, sharedApplicationId: APP, apiBase: rest.url });
  await connector.connect(USER.id, own.token);
  assert.equal(own.endpoint, `${node.url}/interactions/${own.id}`);

  const files = { "bot.ts": readFileSync(new URL("../examples/counter-bot/bot.ts", import.meta.url), "utf8") };
  const { script, manifest } = await bundleBot(files, "bot.ts", { pool: v8 });
  await node.directory.upsertBot({ id: "counter", name: "counter", description: "Counts" });
  await node.directory.bind("counter", GUILD, [CHANNEL]);
  const admin = { directory: node.directory, registrar: new CommandRegistrar({ rest: new DiscordRest({ token: "bot-token", baseUrl: rest.url }), applicationId: APP, directory: node.directory }), apps: connector };
  await moveBot(admin, "counter", own.id);
  await node.release("counter", (await node.versions.create("counter", script, manifest)).version);
  assert.deepEqual(own.commands.map(command => command.name), ["add", "show"], "top-level global commands of the app");
  assert.equal(rest.find("POST", new RegExp(`/applications/${APP}/guilds/`)).length, 0, "nothing under the shared app");

  const post = async (interaction: object) => {
    const body = JSON.stringify(interaction);
    const response = await fetch(`${node.url}/interactions/${own.id}`, { method: "POST", headers: { "content-type": "application/json", ...signRequest(own.keys.privateKey, body) }, body });
    assert.equal(response.status, 200);
    return response.json();
  };
  const base = () => ({ id: snowflake(), application_id: own.id, token: `token-${snowflake()}`, guild_id: GUILD, channel_id: CHANNEL, member: { user: USER } });
  const edits = (token: string) => rest.find("PATCH", `/webhooks/${own.id}/${token}/messages/@original`);

  const add = { ...base(), type: 2, data: { id: "600000000000000002", name: "add", type: 1, options: [{ name: "amount", type: 4, value: 2 }] } };
  assert.deepEqual(await post(add), { type: 5 });
  await until(() => edits(add.token).length === 1, 15_000);
  assert.equal(edits(add.token)[0].body.content, "The count is **2**.");
  assert.equal(edits(add.token)[0].body.components[0].components[0].custom_id, "b:counter:add-one");

  const click = { ...base(), type: 3, message: { id: snowflake() }, data: { custom_id: "b:counter:add-one", component_type: 2 } };
  assert.deepEqual(await post(click), { type: 6 });
  await until(() => edits(click.token).length === 1, 15_000);
  assert.equal(edits(click.token)[0].body.content, "The count is **3**.");

  // A mention of the app's own user, through the app's own gateway connection (the node holds shard 0, so it holds the
  // apps' connections too); the reply is ctx.ai's, sent with the app's token.
  // Its live connection, once the app has handled READY there (its heartbeats carry a sequence): the app's gateway may
  // have reconnected since it first identified (and resumed elsewhere), and before READY an ack read late has it identify
  // again on a new session, so what was sent on this one is lost.
  const live = () => gateway.connections.find(c => c.ws.readyState === c.ws.OPEN && gateway.sessionOf(c) !== undefined
    && c.received.some(p => (p.op === 2 || p.op === 6) && p.d.token === own.token) && c.received.some(p => p.op === 1 && p.d !== null));
  await gateway.until(() => live() !== undefined);
  const appConnection = live()!;
  const mention = { id: snowflake(), channel_id: CHANNEL, guild_id: GUILD, author: USER, content: `<@${own.botUserId}> how high can you count?`, mentions: [{ id: own.botUserId, username: "Counter Deluxe", bot: true }] };
  gateway.dispatch(appConnection, gateway.sessionOf(appConnection)!, "MESSAGE_CREATE", mention);
  await until(() => rest.find("POST", `/channels/${CHANNEL}/messages`).length === 1, 15_000);
  const answered = rest.find("POST", `/channels/${CHANNEL}/messages`)[0];
  assert.equal(answered.body.content, "Counting is my favorite thing!");
  assert.equal(answered.body.message_reference.message_id, mention.id);
  assert.equal(answered.headers.authorization, `Bot ${own.token}`);

  // The schedule posts with the app's own token.
  await node.db.query("update bot_schedules set next_at = now() where bot = 'counter' and name = 'daily'");
  await until(() => rest.find("POST", `/channels/${CHANNEL}/messages`).length === 2, 15_000);
  const daily = rest.find("POST", `/channels/${CHANNEL}/messages`)[1];
  assert.equal(daily.body.content, "Daily count: **3**.");
  assert.equal(daily.headers.authorization, `Bot ${own.token}`);

  // The owner resets the token in the portal: the next post gets a 401, and the app needs a new token.
  apps.apps.delete(own.token);
  rest.handler = req => {
    if (req.method === "POST" && req.path === `/channels/${CHANNEL}/messages`) return req.headers.authorization === `Bot ${own.token}` ? { status: 401, body: { message: "401: Unauthorized", code: 0 } } : undefined;
    return apps.handle(req);
  };
  await node.db.query("update bot_schedules set next_at = now() where bot = 'counter' and name = 'daily'");
  await until(() => rest.find("POST", `/channels/${CHANNEL}/messages`).length === 3, 15_000);
  for (let i = 0; i < 100 && (await connector.find(own.id))!.status === "ready"; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal((await connector.find(own.id))!.status, "needs_token");
  // Its users are told plainly; the bot doesn't run.
  const later = await post({ ...base(), type: 2, data: { id: "600000000000000002", name: "show", type: 1 } });
  assert.equal(later.data.content, APP_NOT_READY);
  // And its gateway connection closes.
  await until(() => appConnection.ws.readyState === appConnection.ws.CLOSED, 15_000);
});
