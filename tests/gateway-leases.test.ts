// Gateway connections leased across gateway nodes (src/discord/gateway-leases.ts, DISCORD_SHARDS=leased): the units
// spread by rendezvous hash, a joining node takes only its share, a leaving or dead node's units move, and own apps
// handed between nodes resume rather than identify, so a message sent in between still reaches its bot, once.
// Real Postgres; Discord faked at its HTTP and gateway boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { MessageEvent } from "../src/types.ts";
import { APP_UNIT, AppGateways, DiscordApps, GatewayLeases, LocalTokenVault, MemoryGatewayState, PgBotDirectory, preferred } from "../src/discord/index.ts";
import { Ownership } from "../src/storage/index.ts";
import { FakeApps, FakeGateway, FakeRest, snowflake, until } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const ANA = "300000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const USER = { id: "300000000000000005", username: "ana", global_name: "Ana" };

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
after(async () => { await pg?.close(); });

/** A gateway node: its heartbeat (Ownership) and its leases. */
async function member(node: string, options: { ttlMs?: number; orphanMs?: number; maxMoves?: number } = {}) {
  const ownership = new Ownership(pg!.db, { node, ttlMs: options.ttlMs ?? 30_000 });
  await ownership.start();
  after(() => ownership.stop());
  const leases = new GatewayLeases({ db: pg!.db, node, session: () => ownership.sessionId, orphanMs: options.orphanMs ?? 60_000, ...(options.maxMoves ? { maxMoves: options.maxMoves } : {}) });
  return { node, ownership, leases };
}

async function holders(prefix: string): Promise<Map<string, string>> {
  const { rows } = await pg!.db.query<{ unit: string; node: string }>(`
    select l.unit, l.node from gateway_leases l join nodes n on n.node = l.node and n.session = l.session
    where n.expires_at > now() and starts_with(l.unit, $1)`, [prefix]);
  return new Map(rows.map(row => [row.unit, row.node]));
}

test("preferred: stable, and a new member takes about its share and nothing from the others' between themselves", () => {
  const units = Array.from({ length: 400 }, (_, i) => `app:${700000000000000000n + BigInt(i)}`);
  const two = new Map(units.map(unit => [unit, preferred(unit, ["a", "b"])]));
  assert.deepEqual(new Map(units.map(unit => [unit, preferred(unit, ["b", "a"])])), two, "order of members doesn't matter");
  const three = new Map(units.map(unit => [unit, preferred(unit, ["a", "b", "c"])]));
  let moved = 0;
  for (const unit of units) {
    if (three.get(unit) === two.get(unit)) continue;
    assert.equal(three.get(unit), "c", "a unit only ever moves to the new member");
    moved++;
  }
  assert.ok(moved > 400 / 3 - 50 && moved < 400 / 3 + 50, `about a third moved (${moved})`);
  assert.equal(preferred("x", []), undefined);
});

test("leases: one node takes all; a second takes its share as the first gives it; a leaver's and a dead node's move", { skip, timeout: 60_000 }, async () => {
  const prefix = "t1:";
  const units = Array.from({ length: 12 }, (_, i) => `${prefix}${i}`);
  const a = await member("lease-a");
  const planA = await a.leases.plan(prefix, units);
  assert.equal(planA.hold.size, 12, "alone, it takes every unit");

  const b = await member("lease-b");
  // b isn't preferred for anything yet held: it takes nothing until a gives.
  assert.equal((await b.leases.plan(prefix, units)).hold.size, 0);
  const forB = units.filter(unit => preferred(unit, ["lease-a", "lease-b"]) === "lease-b");
  assert.ok(forB.length > 0 && forB.length < 12, `b is preferred for some (${forB.length})`);
  // a gives b's (at most maxMoves a plan), and releases each once handed off; b takes them.
  for (let round = 0; round < 10; round++) {
    const plan = await a.leases.plan(prefix, units);
    for (const unit of plan.give) assert.ok(forB.includes(unit));
    await a.leases.release([...plan.give]);
    await b.leases.plan(prefix, units);
    if ((await holders(prefix)).size === 12 && [...(await holders(prefix)).entries()].every(([unit, node]) => node === preferred(unit, ["lease-a", "lease-b"]))) break;
  }
  const split = await holders(prefix);
  assert.equal(split.size, 12, "every unit held once");
  for (const [unit, node] of split) assert.equal(node, preferred(unit, ["lease-a", "lease-b"]), unit);

  // A unit no longer wanted is let go by its holder.
  const [dropped] = [...split].find(([, node]) => node === "lease-a")!;
  await a.leases.plan(prefix, units.filter(unit => unit !== dropped));
  assert.equal((await holders(prefix)).has(dropped), false);

  // b leaves (a drain): a, the only member left, is preferred for all of b's once b releases them. Until then b keeps
  // running them: a plan after the leave holds them (not lost, which would close them with nothing saved), and takes
  // and gives nothing.
  await b.leases.leave();
  const held = [...split].filter(([, node]) => node === "lease-b").map(([unit]) => unit).sort();
  const left = await b.leases.plan(prefix, units);
  assert.deepEqual([...left.hold].sort(), held, "a node that left holds what it held");
  assert.equal(left.give.size, 0, "and gives nothing");
  assert.equal((await a.leases.plan(prefix, units)).give.size, 0, "and a gives nothing to it");
  assert.deepEqual([...(await b.leases.plan(prefix, [...units, `${prefix}free`])).hold].sort(), held, "nor takes a free unit");
  await b.leases.releaseAll();
  await a.leases.plan(prefix, units);
  assert.deepEqual([...(await holders(prefix)).values()].filter(node => node !== "lease-a"), []);
  assert.equal((await holders(prefix)).size, 12);

  // a dies (its heartbeat stops): c takes every unit once a's heartbeat has expired, a's sessions no longer live.
  const c = await member("lease-c");
  assert.equal((await c.leases.plan(prefix, units)).hold.size, 0, "a's are live: not c's to take");
  a.ownership.stop();
  await pg!.db.query("update nodes set expires_at = now() - interval '1 millisecond' where node = $1", [a.node]);
  assert.equal((await c.leases.plan(prefix, units)).hold.size, 12);
});

test("leases: a free unit whose preferred member doesn't take it is taken by another after orphanMs", { skip, timeout: 30_000 }, async () => {
  const prefix = "t2:";
  const a = await member("orphan-a", { orphanMs: 300 });
  const b = await member("orphan-b", { orphanMs: 300 });
  await b.leases.plan(prefix, []);
  const unit = Array.from({ length: 50 }, (_, i) => `${prefix}${i}`).find(u => preferred(u, ["orphan-a", "orphan-b"]) === "orphan-b")!;
  assert.equal((await a.leases.plan(prefix, [unit])).hold.size, 0, "b is preferred");
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.deepEqual([...(await a.leases.plan(prefix, [unit])).hold], [unit], "b didn't take it: a does");
  // Then a gives it to b, which takes it.
  assert.deepEqual([...(await a.leases.plan(prefix, [unit])).give], [unit]);
});

test("own apps spread over two gateway nodes; one joining resumes what it takes, one draining hands everything to the other", { skip, timeout: 90_000 }, async () => {
  const rest = await new FakeRest().start();
  const gateway = await new FakeGateway().start();
  gateway.heartbeatInterval = 3_600_000;
  const fakes = new FakeApps();
  rest.handler = req => req.path === "/gateway/bot"
    ? { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } } }
    : fakes.handle(req);
  after(async () => { await Promise.all([rest.stop(), gateway.stop()]); });
  await pg!.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [ANA]);
  // Only this test's two nodes are members.
  await pg!.db.query("delete from gateway_members");
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const made = [];
  for (let i = 0; i < 6; i++) {
    const app = fakes.add({ owner: ANA });
    await apps.connect(ANA, app.token);
    await directory.upsertBot({ id: `bot${i}`, name: `bot${i}` });
    await directory.setApp(`bot${i}`, app.id);
    await directory.bind(`bot${i}`, GUILD, [CHANNEL]);
    made.push(app);
  }
  const state = new MemoryGatewayState();
  const events: MessageEvent[] = [];
  const node = async (name: string) => {
    const { leases } = await member(name);
    const gateways = new AppGateways({
      apps, directory, dispatch: event => { events.push(event as MessageEvent); }, claim: key => state.claim(key), sessions: state, leases,
      intervalMs: 60_000, retryMs: 0, checkMs: 3_600_000, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {},
    });
    after(() => gateways.stop());
    return { name, leases, gateways };
  };
  const tokenOf = (conn: (typeof gateway.connections)[number]) => conn.received.find(p => p.op === 2 || p.op === 6)?.d?.token as string | undefined;
  const open = () => gateway.connections.filter(conn => conn.closeCode === undefined && tokenOf(conn));
  const ready = () => open().filter(conn => gateway.sessionOf(conn));

  const a = await node("apps-a");
  await a.gateways.reconcile();
  await gateway.until(() => ready().length === 6);
  assert.equal(a.gateways.connected.length, 6, "alone, a connects every app");
  const sessions = new Map(ready().map(conn => [tokenOf(conn)!, gateway.sessionOf(conn)!]));

  const b = await node("apps-b");
  const forB = made.filter(app => preferred(`${APP_UNIT}${app.id}`, ["apps-a", "apps-b"]) === "apps-b");
  assert.ok(forB.length > 0 && forB.length < 6, `b is preferred for some (${forB.length})`);
  // b's first reconcile makes it a member (nothing is free to take); a's then gives (hands off and releases), and b's
  // next takes and resumes.
  await b.gateways.reconcile();
  assert.deepEqual(b.gateways.connected, []);
  await a.gateways.reconcile();
  await b.gateways.reconcile();
  await gateway.until(() => ready().length === 6 && open().length === 6);
  assert.deepEqual(new Set(b.gateways.connected), new Set(forB.map(app => app.id)));
  assert.equal(a.gateways.connected.length, 6 - forB.length);
  for (const app of forB) {
    const conns = gateway.connections.filter(conn => tokenOf(conn) === app.token);
    assert.equal(conns.length, 2, "one connection on a, then one on b");
    assert.equal(conns[0]!.closeCode, 4000, "a closed it resumably");
    assert.equal(conns[1]!.received.find(p => p.op === 6)?.d.session_id, sessions.get(app.token), "b resumed a's session");
    assert.ok(!conns[1]!.received.some(p => p.op === 2), "and did not identify");
  }

  // a drains: no longer a member, every connection handed off, every lease released. Messages sent meanwhile reach
  // their bots once b resumes.
  await a.leases.leave();
  // A reconcile that plans after the leave (its timer fired as the drain began) keeps every connection: none is lost,
  // closed with nothing saved, so b resumes each.
  await a.gateways.reconcile();
  assert.equal(a.gateways.connected.length, 6 - forB.length, "a still runs its apps");
  await a.gateways.handoff();
  const away = made.filter(app => !forB.includes(app)).map(app => {
    const message = { id: snowflake(), channel_id: CHANNEL, guild_id: GUILD, author: USER, content: "while moving" };
    gateway.dispatchTo(sessions.get(app.token)!, "MESSAGE_CREATE", message);
    return message;
  });
  await a.leases.releaseAll();
  await b.gateways.reconcile();
  await gateway.until(() => ready().length === 6 && open().length === 6);
  assert.equal(b.gateways.connected.length, 6, "b holds every app");
  assert.equal(gateway.connections.filter(conn => conn.received.some(p => p.op === 2)).length, 6, "only the first six connections identified");
  await until(() => away.every(message => events.some(event => event.message.id === message.id)), 5_000);
  for (const message of away) assert.equal(events.filter(event => event.message.id === message.id).length, 1);
});

test("the watcher: leased gateway members but no shared shard held is gateway_missing", { skip, timeout: 30_000 }, async () => {
  const { detect, reconcile, notify, THRESHOLDS } = await import("../src/ops/watcher.ts");
  await pg!.db.query("delete from gateway_members");
  await pg!.db.query("delete from gateway_leases");
  const start = Date.now();
  const find = async (elapsed = 0) => (await detect(pg!.db, { now: new Date(start + elapsed) })).filter(finding => finding.key === "gateway:missing");
  const missing = async (elapsed = 0) => (await find(elapsed)).length > 0;
  assert.equal(await missing(), false, "no leased members: nothing said");
  const m = await member("watched");
  await m.leases.plan("app:", []);
  assert.equal(await missing(), false, "first observation: handover grace");
  assert.equal(await missing(THRESHOLDS.gatewayMissingGraceMs), false, "the full handover window is allowed");
  await reconcile(pg!.db, await find(THRESHOLDS.gatewayMissingGraceMs));
  assert.equal((await pg!.db.query("select count(*)::int as n from ops_findings where key = 'gateway:missing'")).rows[0].n, 0);
  await m.leases.plan("shared:", ["shared:0/1"]);
  assert.equal(await missing(THRESHOLDS.gatewayMissingGraceMs + 1), false, "recovery cancels the grace");
  await m.leases.releaseAll();
  assert.equal(await missing(180_000), false, "a new gap starts a new grace");
  // A short recovery between watcher checks also resets the grace, even if the lease is released again.
  await m.leases.plan("shared:", ["shared:0/1"]);
  await m.leases.releaseAll();
  assert.equal(await missing(240_000), false, "the lease holder reset the previous spell");
  // A separate detect call uses the durable first observation, as a replacement watcher would.
  const [finding] = await find(360_001);
  assert.equal(finding.severity, "critical");
  assert.equal(finding.confirmMs, undefined, "no second email delay after the grace");
  await reconcile(pg!.db, [finding]);
  const subjects: string[] = [];
  await notify(pg!.db, { from: "ops@example.com", to: ["team@example.com"], mailer: { send: async message => { subjects.push(message.subject); } } });
  assert.equal(subjects.length, 1);
  assert.match(subjects[0], /CRITICAL/);
  await m.leases.plan("shared:", ["shared:0/1"]);
  assert.equal(await missing(360_002), false);
});

test("the watcher: static nodes also get the handover grace; expired heartbeats do not count as holders", { skip, timeout: 30_000 }, async () => {
  const { detect, THRESHOLDS } = await import("../src/ops/watcher.ts");
  const db = pg!.db;
  await db.query("delete from gateway_members");
  await db.query("delete from gateway_leases");
  await db.query("delete from ops_state where key = 'gateway_missing_since'");
  const live = await member("static-none");
  await db.query("insert into app_nodes (node, url) values ($1, 'http://unused')", [live.node]);
  await db.query("insert into ops_events (kind, node, detail) values ('node_started', $1, $2)", [live.node, JSON.stringify({ gateway: "none" })]);
  const start = Date.now();
  const missing = async (elapsed: number) => (await detect(db, { now: new Date(start + elapsed) })).filter(finding => finding.check === "gateway_missing");
  assert.equal((await missing(0)).length, 0);
  assert.equal((await missing(THRESHOLDS.gatewayMissingGraceMs + 1))[0].severity, "critical");
  const dead = await member("static-dead");
  await db.query("insert into app_nodes (node, url) values ($1, 'http://unused')", [dead.node]);
  await db.query("insert into ops_events (kind, node, detail) values ('node_started', $1, $2)", [dead.node, JSON.stringify({ gateway: "0/1" })]);
  dead.ownership.stop();
  await db.query("update nodes set expires_at = now() - interval '1 second' where node = $1", [dead.node]);
  assert.equal((await missing(THRESHOLDS.gatewayMissingGraceMs + 2)).length, 1, "a dead static holder does not hide the outage");
  await db.query("insert into ops_events (kind, node, detail) values ('node_started', $1, $2)", [live.node, JSON.stringify({ gateway: "0/1" })]);
  assert.equal((await missing(THRESHOLDS.gatewayMissingGraceMs + 3)).length, 0, "a live static holder resets the grace");
  assert.equal((await db.query("select * from ops_state where key = 'gateway_missing_since'")).rows.length, 0);
});
