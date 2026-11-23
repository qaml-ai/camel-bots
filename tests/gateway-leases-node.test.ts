// Leased gateway nodes (DISCORD_SHARDS=leased; src/app/node.ts, src/discord/gateway-leases.ts): the shared app's shards
// spread over the gateway nodes, each run by one of them; a drained node's shards are resumed by another, so a message
// sent while moving still reaches its bot, once; a crashed node's are taken over once its heartbeat expires; a drain
// hands its connections on at once, without waiting for the messages it is still handling.
// Real Postgres; Discord faked at its HTTP and gateway boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { APP_UNIT, DiscordApps, LocalTokenVault, preferred } from "../src/discord/index.ts";
import { FakeApps, FakeGateway, FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const CHANNEL = "200000000000000001";

test("leased: the shared app's shards spread over the gateway nodes; a drain hands its shards on resumably, a crash after its heartbeat", { timeout: 90_000 }, async () => {
  const rest = await new FakeRest().start();
  const gateway = await new FakeGateway().start();
  gateway.heartbeatInterval = 3_600_000;
  rest.handler = (req) => {
    if (req.method === "GET" && req.path === "/gateway/bot") return { body: { url: gateway.url, shards: 6, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 16 } } };
    if (req.method === "GET" && req.path === "/users/@me") return { body: { id: "999000000000000001", username: "camel", bot: true } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const v8 = new LocalWorkerdExec();
  const nodes: BotsNode[] = [];
  after(async () => {
    for (const node of nodes) await node.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), gateway.stop()]);
  });
  const keys = ed25519();
  const objects = new MemoryObjectStore();
  const start = async (name: string) => {
    const node = await createNode({
      node: name, database: pool(), dir: tempDir(), objects, port: 0, internalSecret: "test-secret", pool: v8, ownershipTtlMs: 2_000,
      discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: { leased: true } },
      gatewayLeases: { tickMs: 100 },
      camelRun: { url: "http://127.0.0.1:9", apiKey: "k", dailyUsd: 1, configureCredits: false },
    });
    nodes.push(node);
    return node;
  };
  const shardOf = (conn: (typeof gateway.connections)[number]) => {
    const session = gateway.sessionOf(conn);
    return session ? gateway.sessions.get(session)!.shard[0] : undefined;
  };
  // Each shard's live connection (open, on a session): one per shard, never two.
  const live = () => gateway.connections.filter(conn => conn.closeCode === undefined && shardOf(conn) !== undefined);
  const covered = () => new Set(live().map(shardOf)).size === 6 && live().length === 6;
  const holders = async (node: BotsNode) => (await node.db.query<{ unit: string; node: string }>("select unit, node from gateway_leases order by unit")).rows;

  const a = await start("node-a");
  await gateway.until(covered, 15_000);
  assert.deepEqual((await holders(a)).map(row => row.node), Array(6).fill("node-a"), "alone, a runs every shard");
  const sessions = new Map(live().map(conn => [shardOf(conn)!, gateway.sessionOf(conn)!]));

  const b = await start("node-b");
  // b takes its share: a gives each, b resumes it.
  for (let i = 0; i < 200 && new Set((await holders(a)).map(row => row.node)).size < 2; i++) await new Promise(r => setTimeout(r, 50));
  await gateway.until(covered, 15_000);
  const taken = (await holders(a)).filter(row => row.node === "node-b");
  assert.deepEqual(taken.map(row => row.unit), [...Array(6).keys()].map(shard => `shared:${shard}/6`).filter(unit => preferred(unit, ["node-a", "node-b"]) === "node-b"), "the ones it is preferred for");
  assert.ok(taken.length > 0 && taken.length < 6, `b runs some shards (${taken.length})`);
  assert.equal(gateway.connections.filter(conn => conn.received.some(p => p.op === 2)).length, 6, "moving a shard resumed it: six identifies in all");

  // Bound in Postgres, so both nodes route to it.
  await a.directory.upsertBot({ id: "counter", name: "counter" });
  // A server on each shard: (id >> 22) % 6.
  const guilds = [...Array(6).keys()].map(shard => String(BigInt(6_000_000 + shard) << 22n));
  for (const guild of guilds) await a.directory.bind("counter", guild, [CHANNEL]);
  const inboxed = async (id: string) => (await a.db.query("select 1 from event_inbox where key = $1", [`shared:MESSAGE_CREATE:${id}`])).rows.length;

  // a drains: its shards go to b, which resumes them; a message sent on each while it moves arrives once.
  const before = gateway.connections.length;
  const drained = a.drain();
  const away = [...sessions].map(([shard, session]) => {
    const message = { id: snowflake(), channel_id: CHANNEL, guild_id: guilds[shard], author: { id: "300000000000000001", username: "ana" }, content: "counter, while moving" };
    gateway.dispatchTo(session, "MESSAGE_CREATE", message);
    return message;
  });
  await drained;
  await gateway.until(covered, 15_000);
  assert.deepEqual((await holders(b)).map(row => row.node), Array(6).fill("node-b"), "b runs every shard");
  assert.ok(!gateway.connections.slice(before).some(conn => conn.received.some(p => p.op === 2)), "b resumed a's shards, identified none");
  for (const message of away) {
    for (let i = 0; i < 200 && !(await inboxed(message.id)); i++) await new Promise(r => setTimeout(r, 25));
    assert.equal(await inboxed(message.id), 1, "sent while moving, received once");
  }

  // c joins, then b crashes: c takes every shard once b's heartbeat expires (fresh sessions: nothing saved to resume).
  const c = await start("node-c");
  for (let i = 0; i < 200 && new Set((await holders(c)).map(row => row.node)).size < 2; i++) await new Promise(r => setTimeout(r, 50));
  await b.crash();
  for (let i = 0; i < 200 && (await holders(c)).some(row => row.node !== "node-c"); i++) await new Promise(r => setTimeout(r, 50));
  await gateway.until(covered, 15_000);
  assert.deepEqual((await holders(c)).map(row => row.node), Array(6).fill("node-c"), "c runs every shard");
});

// 2026-11-10: a draining gateway node kept every lease, the shared app's shard among them, until the messages its own
// apps' connections were still handling had run. One own app's bot had a backlog of audit events then, so for 32 s no
// node ran the shared shard and every message on it reached its bot up to 33 s late. A drain lets each connection go
// as soon as its session is saved; what it was handling still finishes there. Here an own app's message is held up
// (its thread's parent is looked up on Discord, which answers after 8 s) while its node drains.
test("leased: a drain hands its connections on at once, while a message it is still handling finishes", { timeout: 90_000 }, async () => {
  const GUILD = "100000000000000001";
  const THREAD = "200000000000000009";
  const OWNER = "300000000000000007";
  const USER = { id: "300000000000000001", username: "ana" };
  const LOOKUP_MS = 8_000;
  const rest = await new FakeRest().start();
  const gateway = await new FakeGateway().start();
  gateway.heartbeatInterval = 3_600_000;
  const fakeApps = new FakeApps();
  rest.handler = (req) => {
    if (req.method === "GET" && req.path === "/gateway/bot") return { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 16 } } };
    if (req.method === "GET" && req.path === "/users/@me" && req.headers.authorization === "Bot bot-token") return { body: { id: "999000000000000001", username: "camel", bot: true } };
    if (req.method === "GET" && req.path === `/channels/${THREAD}`) return { body: { id: THREAD, type: 11, guild_id: GUILD, parent_id: CHANNEL }, delayMs: LOOKUP_MS };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return fakeApps.handle(req);
  };
  const { pool } = await testDatabase();
  const v8 = new LocalWorkerdExec();
  const nodes: BotsNode[] = [];
  after(async () => {
    for (const node of nodes) await node.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), gateway.stop()]);
  });
  const keys = ed25519();
  const objects = new MemoryObjectStore();
  const vault = new LocalTokenVault(randomBytes(32));
  const start = async (name: string) => {
    const node = await createNode({
      node: name, database: pool(), dir: tempDir(), objects, port: 0, internalSecret: "test-secret", pool: v8,
      discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: { leased: true } },
      gatewayLeases: { tickMs: 100 },
      appGateways: { identifyIntervalMs: 0, reconnectBaseMs: 10 },
      apps: { vault },
      web: { publicUrl: "https://bots.example.com", clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters" },
      camelRun: { url: "http://127.0.0.1:9", apiKey: "k", dailyUsd: 1, configureCredits: false },
    });
    nodes.push(node);
    return node;
  };
  const tokenOf = (conn: (typeof gateway.connections)[number]) => conn.received.find(p => p.op === 2 || p.op === 6)?.d.token as string | undefined;
  // A token's open connection that has handled READY or RESUMED (asked for a heartbeat, it sends the sequence it saw),
  // so a handoff saves a session to resume.
  const live = (token: string) => gateway.connections.find(conn => tokenOf(conn) === token && conn.closeCode === undefined && gateway.sessionOf(conn) !== undefined);
  const settled = async (token: string) => {
    await gateway.until(() => live(token) !== undefined, 15_000);
    live(token)!.send({ op: 1 });
    await gateway.until(() => live(token)?.received.some(p => p.op === 1 && p.d !== null) ?? false, 15_000);
    return gateway.sessionOf(live(token)!)!;
  };
  // As Discord: on the session's connection now, else kept for when it resumes.
  const sendTo = (session: string, message: object) => {
    const conn = gateway.connections.find(c => gateway.sessionOf(c) === session && c.closeCode === undefined && c.ws.readyState === c.ws.OPEN);
    if (conn) return gateway.dispatch(conn, session, "MESSAGE_CREATE", message);
    const state = gateway.sessions.get(session)!;
    state.log.push({ s: ++state.seq, t: "MESSAGE_CREATE", d: message });
  };
  const message = (channel: string, content: string) => ({ id: snowflake(), channel_id: channel, guild_id: GUILD, author: USER, content });

  const a = await start("node-a");
  await a.db.query("insert into users (id, name) values ($1, 'Owner')", [OWNER]);
  const own = fakeApps.add({ owner: OWNER });
  await new DiscordApps({ db: a.db, vault, publicUrl: a.url, sharedApplicationId: APP, apiBase: rest.url }).connect(OWNER, own.token);
  // An own app's bot in CHANNEL (and its threads), and a shared app's bot there.
  await a.directory.upsertBot({ id: "warden", name: "warden" });
  await a.directory.setApp("warden", own.id);
  await a.directory.bind("warden", GUILD, [CHANNEL]);
  await a.directory.upsertBot({ id: "counter", name: "counter" });
  await a.directory.bind("counter", GUILD, [CHANNEL]);
  const shared = await settled("bot-token");
  const app = await settled(own.token);
  // b joins, named so that a stays preferred for both units: b takes nothing until a drains.
  const units = ["shared:0/1", `${APP_UNIT}${own.id}`];
  const bName = [...Array(64).keys()].map(i => `node-b${i}`).find(name => units.every(unit => preferred(unit, ["node-a", name]) === "node-a"))!;
  const b = await start(bName);
  const holders = async () => (await a.db.query<{ unit: string; node: string }>("select unit, node from gateway_leases order by unit")).rows;
  for (let i = 0; i < 200 && !(await a.db.query("select 1 from gateway_members where node = $1", [bName])).rows.length; i++) await new Promise(r => setTimeout(r, 25));
  assert.deepEqual((await holders()).map(row => row.node), ["node-a", "node-a"], "a holds the app and the shard");
  const identifies = gateway.connections.filter(conn => conn.received.some(p => p.op === 2)).length;

  // A message in a thread of CHANNEL: a's routing asks Discord for the thread's parent, which takes 8 s.
  const held = message(THREAD, "in a thread");
  sendTo(app, held);
  for (let i = 0; i < 200 && !rest.find("GET", `/channels/${THREAD}`).length; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(rest.find("GET", `/channels/${THREAD}`).length, 1, "a is handling it");

  // a drains meanwhile: it closes both connections resumably. Then a message comes on each, held for its session.
  const draining = Date.now();
  let drainedAt = 0;
  const closing = [live("bot-token")!, live(own.token)!];
  const drained = a.drain().then(() => { drainedAt = Date.now(); });
  await gateway.until(() => closing.every(conn => conn.closeCode !== undefined), 5_000);
  assert.deepEqual(closing.map(conn => conn.closeCode), [4000, 4000], "closed resumably");
  const moving = { shared: message(CHANNEL, "counter, while moving"), app: message(CHANNEL, "warden, while moving") };
  sendTo(shared, moving.shared);
  sendTo(app, moving.app);
  const received = async (key: string) => (await b.db.query<{ created_at: Date }>("select created_at from event_inbox where key = $1", [key])).rows;
  const inboxKeys = { shared: `shared:MESSAGE_CREATE:${moving.shared.id}`, app: `app:${own.id}:MESSAGE_CREATE:${moving.app.id}`, held: `app:${own.id}:MESSAGE_CREATE:${held.id}` };
  for (let i = 0; i < 600 && ((await received(inboxKeys.shared)).length === 0 || (await received(inboxKeys.app)).length === 0); i++) await new Promise(r => setTimeout(r, 25));
  // b resumed both while a was still handling the thread's message: well within the lookup's 8 s.
  for (const [which, key] of [["shared", inboxKeys.shared], ["app", inboxKeys.app]] as const) {
    const rows = await received(key);
    assert.equal(rows.length, 1, `the ${which} message sent while moving reached the inbox once`);
    const late = rows[0]!.created_at.getTime() - draining;
    assert.ok(late < LOOKUP_MS / 2, `the ${which} message was received ${late} ms into the drain, not once a's message was handled`);
  }
  assert.equal(drainedAt, 0, "a is still draining: its message is still being handled");
  assert.deepEqual((await holders()).map(row => row.node), [bName, bName], "b holds the app and the shard");
  assert.equal(gateway.connections.filter(conn => conn.received.some(p => p.op === 2)).length, identifies, "b resumed both, identified neither");

  // a's drain ends once that message is handled: it reached the inbox, once.
  await drained;
  assert.ok(drainedAt - draining >= LOOKUP_MS - 500, `the drain waited for the message it was handling (${drainedAt - draining} ms)`);
  assert.equal((await received(inboxKeys.held)).length, 1, "the message a was handling reached the inbox");
});
