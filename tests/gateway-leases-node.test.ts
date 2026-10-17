// Leased gateway nodes (DISCORD_SHARDS=leased; src/app/node.ts, src/discord/gateway-leases.ts): the shared app's shards
// spread over the gateway nodes, each run by one of them; a drained node's shards are resumed by another, so a message
// sent while moving still reaches its bot, once; a crashed node's are taken over once its heartbeat expires.
// Real Postgres; Discord faked at its HTTP and gateway boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { preferred } from "../src/discord/index.ts";
import { FakeGateway, FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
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
  const v8 = new V8Exec({ prespawn: 0 });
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
