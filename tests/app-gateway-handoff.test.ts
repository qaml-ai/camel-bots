// A node's drain hands its gateway session off through Postgres, and the next node with the gateway resumes it, so a
// message sent while neither is connected still reaches its bot, once (src/app/node.ts, src/discord/gateway-state.ts).
// Real Postgres; Discord faked at its HTTP and gateway boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeGateway, FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";

test("drain hands the gateway session off; the next gateway node resumes it and misses nothing", { timeout: 60_000 }, async () => {
  const rest = await new FakeRest().start();
  const gateway = await new FakeGateway().start();
  rest.handler = (req) => {
    if (req.method === "GET" && req.path === "/gateway/bot") return { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } } };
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
      node: name, database: pool(), dir: tempDir(), objects, port: 0, internalSecret: "test-secret", pool: v8,
      discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: { totalShards: 1 } },
      camelRun: { url: "http://127.0.0.1:9", apiKey: "k", dailyUsd: 1, configureCredits: false },
    });
    nodes.push(node);
    return node;
  };

  const a = await start("node-a");
  // Node A's shard, once it has handled READY: its heartbeats carry a sequence from then on, and it has a session to hand
  // off. Before that, on a busy runner, an ack read late has it identify again on a new session, 5 s on (identifies are
  // spaced), and the first session is dead.
  const shard = () => gateway.connections.find((c) => gateway.sessionOf(c) !== undefined && c.received.some((p) => p.op === 1 && p.d !== null));
  await gateway.until(() => shard() !== undefined, 15_000);
  const session = gateway.sessionOf(shard()!)!;
  // Bound in Postgres, so both nodes route to it.
  await a.directory.upsertBot({ id: "counter", name: "counter" });
  await a.directory.bind("counter", GUILD, [CHANNEL]);
  const claimed = async (id: string) => (await a.db.query("select 1 from event_inbox where key = $1", [`shared:MESSAGE_CREATE:${id}`])).rows.length;
  const message = (content: string) => ({ id: snowflake(), channel_id: CHANNEL, guild_id: GUILD, author: { id: "300000000000000001", username: "ana" }, content });

  await a.drain();
  // Its last connection, not its first: it may have reconnected since.
  const left = gateway.connections.at(-1)!;
  await gateway.until(() => left.closeCode !== undefined);
  assert.equal(left.closeCode, 4000, "closed resumably");
  assert.deepEqual((await a.db.query("select session_id from discord_gateway_sessions")).rows.map((r) => r.session_id), [session]);

  // Sent while no node is connected.
  const away = message("counter, while away");
  gateway.broadcast("MESSAGE_CREATE", away);

  const before = gateway.connections.length;
  const b = await start("node-b");
  const resumed = () => gateway.connections.slice(before).find((c) => c.received.some((p) => p.op === 6));
  await gateway.until(() => resumed() !== undefined);
  assert.equal(resumed()!.received.find((p) => p.op === 6)!.d.session_id, session, "node B resumed node A's session");
  assert.ok(!gateway.connections.slice(before).some((c) => c.received.some((p) => p.op === 2)), "and did not identify");
  assert.equal((await b.db.query("select count(*)::int as n from discord_gateway_sessions")).rows[0].n, 0, "the saved session was taken");

  // The message sent in between reached node B (a resumed session: the app's user came from GET /users/@me).
  for (let i = 0; i < 400 && !(await claimed(away.id)); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(await claimed(away.id), 1);
  assert.ok(rest.find("GET", "/users/@me").length >= 1);
});
