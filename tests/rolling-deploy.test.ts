// A rolling deploy, as ECS runs one (start-before-stop, 100% / 200%), loses no event and delays none by more than a few
// seconds: two leased gateway nodes and a plain node are replaced by three new ones while messages arrive on every shard
// without pause. Each message is written to the inbox once, its bot runs it, and it is received within LATE_MS of being
// sent. The shards move by RESUME (no new IDENTIFY). Real Postgres, v8-exec and SQLite; Discord faked at its HTTP and
// gateway boundary. The production counterpart is the deploy check (src/ops/deploy-check.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { deployCheck } from "../src/ops/deploy-check.ts";
import { FakeGateway, FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const CHANNEL = "200000000000000001";
const SHARDS = 2;
/** The latest a message may reach the inbox after it is sent. */
const LATE_MS = 5_000;

/** Replies to every message in its channels, so each run is seen. */
const BOT = `
export default {
  async message(event: any, ctx: any) { await ctx.reply("seen " + event.message.id); },
};`;

test("a rolling deploy of gateway nodes and nodes loses no message, runs each once, and delays none past a few seconds", { skip, timeout: 240_000 }, async (t) => {
  const rest = await new FakeRest().start();
  const gateway = await new FakeGateway().start();
  gateway.heartbeatInterval = 3_600_000;
  const acknowledged = new Set<string>();
  rest.handler = req => {
    if (req.method === "GET" && req.path === "/gateway/bot") return { body: { url: gateway.url, shards: SHARDS, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 16 } } };
    if (req.method === "GET" && req.path === "/users/@me") return { body: { id: "999000000000000001", username: "camel", bot: true } };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    if (req.method === "POST" && req.path === `/channels/${CHANNEL}/messages`) {
      acknowledged.add(String(req.body.content).slice("seen ".length));
      return { body: { id: snowflake() } };
    }
    return undefined;
  };
  const keys = ed25519();
  const { pool } = await testDatabase();
  const objects = new MemoryObjectStore();
  const v8 = new V8Exec({ prespawn: 2 });
  const nodes: BotsNode[] = [];
  let streaming = false;
  let stream: Promise<void> | undefined;
  t.after(async () => {
    streaming = false;
    await stream;
    for (const node of nodes) await node.crash().catch(() => {});
    v8.close();
    await Promise.all([rest.stop(), gateway.stop()]);
  });
  const start = async (name: string, gatewayNode: boolean) => {
    const node = await createNode({
      node: name, database: pool(), dir: tempDir(), objects, port: 0, internalSecret: "test-secret", pool: v8,
      discord: { token: "bot-token", applicationId: APP, publicKey: keys.publicKeyHex, apiBase: rest.url, gateway: gatewayNode ? { leased: true } : false },
      gatewayLeases: { tickMs: 200 },
      camelRun: { url: "http://127.0.0.1:9", apiKey: "k", dailyUsd: 1, configureCredits: false },
      inboxTickMs: 50,
    });
    nodes.push(node);
    return node;
  };

  const old = [await start("gw-1", true), await start("gw-2", true), await start("node-1", false)];
  // A server on each shard ((id >> 22) % SHARDS), and the bot in each.
  const guilds = [...Array(SHARDS).keys()].map(shard => String(BigInt(SHARDS * 1_000_000 + shard) << 22n));
  const { script, manifest } = await bundleBot({ "bot.ts": BOT }, "bot.ts", { pool: v8 });
  await old[0]!.directory.upsertBot({ id: "echo", name: "echo" });
  for (const guild of guilds) await old[0]!.directory.bind("echo", guild, [CHANNEL]);
  await old[0]!.release("echo", (await old[0]!.versions.create("echo", script, manifest)).version);

  const shardOfSession = (session: string) => gateway.sessions.get(session)!.shard[0];
  const liveShards = () => new Set(gateway.connections.filter(conn => conn.closeCode === undefined && gateway.sessionOf(conn)).map(conn => shardOfSession(gateway.sessionOf(conn)!)));
  await gateway.until(() => liveShards().size === SHARDS, 15_000);

  // As Discord: a shard's message goes to each session open for that shard, now if it is connected, else when it
  // resumes. (A session closed for good keeps a log nobody reads.)
  const sendOnShard = (shard: number, message: object) => {
    for (const [session, state] of gateway.sessions) {
      if (state.shard[0] !== shard) continue;
      const conn = gateway.connections.find(c => gateway.sessionOf(c) === session && c.closeCode === undefined && c.ws.readyState === c.ws.OPEN);
      if (conn) gateway.dispatch(conn, session, "MESSAGE_CREATE", message);
      else state.log.push({ s: ++state.seq, t: "MESSAGE_CREATE", d: message });
    }
  };
  const sent = new Map<string, number>();
  streaming = true;
  // At most 20 a second and eight awaiting a reply. A slow runner must not turn this delivery test into a flood
  // that triggers the bot's intentional backlog shedding. A lost message still stalls the stream and fails the test.
  stream = (async () => {
    for (let i = 0; streaming; i++) {
      while (streaming && sent.size - acknowledged.size >= 8) await new Promise(resolve => setTimeout(resolve, 50));
      if (!streaming) break;
      const id = snowflake();
      sent.set(id, Date.now());
      sendOnShard(i % SHARDS, { id, channel_id: CHANNEL, guild_id: guilds[i % SHARDS], author: { id: "300000000000000001", username: "ana" }, content: `message ${i}` });
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  })();
  /** Wait for `predicate`, up to `ms` (a slow runner gets the time it needs; a broken handoff still fails). */
  const until = async (what: string, predicate: () => Promise<boolean> | boolean, ms = 30_000) => {
    const deadline = Date.now() + ms;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const sentSince = (count: number) => { const at = sent.size; return () => sent.size >= at + count; };
  const identifiesBefore = gateway.connections.filter(conn => conn.received.some(p => p.op === 2)).length;
  const deployStarted = new Date();

  // The deploy: the new tasks start and are healthy (members, taking leases), then the old ones are stopped together,
  // each draining. Messages keep coming before, during and after.
  await until("messages before the deploy", sentSince(10));
  const fresh = [await start("gw-3", true), await start("gw-4", true), await start("node-2", false)];
  const db = fresh[0]!.db;
  await until("the new gateway nodes are members", async () =>
    (await db.query("select count(*)::int as n from gateway_members where node in ('gw-3', 'gw-4')")).rows[0].n === 2);
  await until("messages while old and new overlap", sentSince(20));
  await Promise.all(old.map(node => node.drain()));
  await until("every shard live on the new gateway nodes", async () => liveShards().size === SHARDS
    && (await db.query("select count(*)::int as n from gateway_leases where node in ('gw-3', 'gw-4')")).rows[0].n === SHARDS);
  await until("messages after the deploy", sentSince(20));
  streaming = false;
  await stream;

  const keyOf = (id: string) => `shared:MESSAGE_CREATE:${id}`;
  // Every message reached the inbox once, and ran: one sent to the bot's old owner while it drained waits for the
  // drain to release the bot, then runs on the new owner at its next retry (the inbox backs off up to 15 s).
  for (let i = 0; i < 1_800; i++) {
    const { rows: [row] } = await db.query<{ n: number }>("select count(*)::int as n from event_inbox where key = any($1::text[]) and done_at is not null", [[...sent.keys()].map(keyOf)]);
    if (row!.n === sent.size) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const { rows } = await db.query<{ key: string; created_at: Date; done_at: Date | null; dropped: string | null }>(
    "select key, created_at, done_at, dropped from event_inbox where key = any($1::text[])", [[...sent.keys()].map(keyOf)]);
  assert.ok(sent.size >= 50, `messages kept coming through the deploy (${sent.size})`);
  assert.equal(rows.length, sent.size, "every message reached the inbox: none lost");
  const unrun = rows.filter(row => !row.done_at || row.dropped);
  assert.deepEqual(unrun.map(row => [row.key, row.dropped]), [], `and every one ran (${unrun.length} of ${rows.length} not)`);
  const late = rows.map(row => row.created_at.getTime() - sent.get(row.key.slice("shared:MESSAGE_CREATE:".length))!);
  assert.ok(Math.max(...late) < LATE_MS, `none received later than ${LATE_MS} ms (the latest ${Math.max(...late)} ms)`);
  const replied = new Set(rest.find("POST", `/channels/${CHANNEL}/messages`).map(request => String(request.body.content).slice("seen ".length)));
  const unanswered = [...sent.keys()].filter(id => !replied.has(id));
  const failed = unanswered.length ? (await db.query("select reason, error, node, count(*)::int as n from bot_events where bot = 'echo' and not ok group by 1, 2, 3")).rows : [];
  assert.deepEqual(unanswered, [], `the bot answered every message (its failed runs: ${JSON.stringify(failed)})`);

  // The shards moved by RESUME: no IDENTIFY after the first nodes'.
  assert.equal(gateway.connections.filter(conn => conn.received.some(p => p.op === 2)).length, identifiesBefore);
  assert.deepEqual([...liveShards()].sort(), [...Array(SHARDS).keys()]);
  const { rows: holders } = await db.query<{ node: string }>("select distinct node from gateway_leases");
  assert.ok(holders.every(row => row.node === "gw-3" || row.node === "gw-4"), "the new gateway nodes hold every shard");

  // The production check over the same window agrees: nothing lost, nothing late.
  const report = await deployCheck(db, { since: deployStarted, lateMs: LATE_MS });
  assert.equal(report.state, "ok", JSON.stringify(report));
  assert.equal(report.dropped, 0);
});
