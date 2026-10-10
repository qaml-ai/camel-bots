// A bring-your-own app's gateway recovers by itself (src/discord/app-gateways.ts) and says how it is doing
// (DiscordApps.setGateway, appHealth): a dropped socket and missed heartbeat acks resume; a connection that stays down
// is connected afresh by the watchdog; a 4004 marks the token needs_token and a new one, saved on any node, reconnects
// with no other step; the next node to hold the apps resumes their sessions. Real Postgres; Discord faked.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { MessageEvent } from "../src/types.ts";
import { appHealth } from "../src/api/apps.ts";
import { AppGateways, DiscordApps, LocalTokenVault, MemoryGatewayState, PgBotDirectory } from "../src/discord/index.ts";
import { FakeApps, FakeGateway, FakeRest, snowflake, until } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const ANA = "300000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const USER = { id: "300000000000000005", username: "ana", global_name: "Ana" };

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
const rest = await new FakeRest().start();
const gateway = await new FakeGateway().start();
const fakes = new FakeApps();
rest.handler = req => req.path === "/gateway/bot"
  ? { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } } }
  : fakes.handle(req);
after(async () => { await Promise.all([rest.stop(), gateway.stop()]); await pg?.close(); });
beforeEach(async () => {
  if (!pg) return;
  gateway.ackHeartbeats = true;
  gateway.sendHello = true;
  await pg.db.query("delete from discord_bots");
  await pg.db.query("delete from discord_apps");
  await pg.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [ANA]);
});

/** An app serving a bot bound to CHANNEL, and AppGateways holding it (`options` overrides theirs). */
async function setup(options: Partial<ConstructorParameters<typeof AppGateways>[0]> = {}) {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  const bot = `bot${randomBytes(3).toString("hex")}`;
  await directory.upsertBot({ id: bot, name: bot });
  await directory.setApp(bot, app.id);
  await directory.bind(bot, GUILD, [CHANNEL]);
  const state = new MemoryGatewayState();
  const events: MessageEvent[] = [];
  const holder = (more: Partial<ConstructorParameters<typeof AppGateways>[0]> = {}) => {
    const gateways = new AppGateways({
      apps, directory, dispatch: event => { events.push(event as MessageEvent); }, claim: key => state.claim(key), sessions: state,
      intervalMs: 60_000, retryMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {}, ...options, ...more,
    });
    after(() => gateways.stop());
    return gateways;
  };
  /** The connections that identified or resumed with the app's current token. */
  const mine = () => gateway.connections.filter(conn => conn.received.some(p => (p.op === 2 || p.op === 6) && p.d?.token === app.token));
  const live = (conn: (typeof gateway.connections)[number]) => conn.closeCode === undefined && conn.received.some(p => p.op === 1 && p.d >= 1);
  const health = async () => appHealth((await apps.find(app.id))!);
  /** A message on the app's session now; resolves once its bot got it. */
  const message = async (conn: (typeof gateway.connections)[number]) => {
    const id = snowflake();
    gateway.dispatch(conn, gateway.sessionOf(conn)!, "MESSAGE_CREATE", { id, channel_id: CHANNEL, guild_id: GUILD, author: USER, content: "hi" });
    await until(() => events.some(event => event.message.id === id));
  };
  return { apps, app, holder, mine, live, health, message, events };
}

/** Wait for `predicate` (async), polling. */
async function eventually(predicate: () => Promise<boolean>, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test("a dropped socket resumes, and the app shows connected again", { skip, timeout: 30_000 }, async () => {
  const { holder, mine, live, health, message } = await setup();
  const gateways = holder();
  await gateways.reconcile();
  await gateway.until(() => mine().length === 1 && live(mine()[0]!));
  await eventually(async () => (await health()).messages === "arriving");
  mine()[0]!.ws.terminate();
  await gateway.until(() => mine().length === 2 && live(mine()[1]!));
  assert.ok(mine()[1]!.received.some(p => p.op === 6), "resumed");
  await eventually(async () => (await health()).messages === "arriving");
  await message(mine()[1]!);
});

test("missed heartbeat acks: the connection is dropped and resumed", { skip, timeout: 30_000 }, async () => {
  const { holder, mine, live, health, message } = await setup();
  const gateways = holder();
  await gateways.reconcile();
  await gateway.until(() => mine().length === 1 && live(mine()[0]!));
  gateway.ackHeartbeats = false;
  await gateway.until(() => mine().length === 2);
  gateway.ackHeartbeats = true;
  await gateway.until(() => live(mine().at(-1)!));
  assert.ok(mine().at(-1)!.received.some(p => p.op === 6), "resumed");
  await message(mine().at(-1)!);
  await eventually(async () => (await health()).messages === "arriving");
});

test("a connection that stays down is reported, then connected afresh by the watchdog", { skip, timeout: 30_000 }, async () => {
  const { holder, mine, live, health, message, apps, app } = await setup({ staleMs: 300 });
  const gateways = holder();
  await gateways.reconcile();
  await gateway.until(() => mine().length === 1 && live(mine()[0]!));
  // Discord stops answering: no HELLO on the reconnects, so it never comes back up by itself in time.
  gateway.sendHello = false;
  mine()[0]!.ws.terminate();
  await eventually(async () => (await apps.find(app.id))!.gateway?.state === "reconnecting");
  assert.equal((await health()).messages, "connecting", "a short reconnect isn't a problem yet");
  // Down past the grace: a problem, said in words.
  await pg!.db.query("update discord_apps set gateway_since = now() - interval '5 minutes' where application_id = $1", [app.id]);
  const down = await health();
  assert.equal(down.messages, "not arriving");
  assert.match(down.problem!, /disconnected from Discord since .* reconnecting it by itself/);
  // Past staleMs (seen down at one reconcile, still down at a later one), the watchdog drops it and connects afresh;
  // once Discord answers again, it is healthy again.
  await gateways.reconcile();
  await new Promise(resolve => setTimeout(resolve, 350));
  gateway.sendHello = true;
  const before = mine().length;
  await gateways.reconcile();
  await gateway.until(() => mine().length > before && live(mine().at(-1)!));
  await message(mine().at(-1)!);
  await eventually(async () => (await health()).messages === "arriving");
  assert.equal((await health()).problem, undefined);
});

test("4004: needs_token and offline, said to the owner; a new token saved anywhere reconnects with no other step", { skip, timeout: 30_000 }, async () => {
  const { holder, mine, live, health, message, apps, app } = await setup();
  const gateways = holder();
  await gateways.reconcile();
  await gateway.until(() => mine().length === 1 && live(mine()[0]!));
  mine()[0]!.ws.close(4004);
  await eventually(async () => (await apps.find(app.id))!.status === "needs_token");
  const broken = await health();
  assert.equal(broken.messages, "not arriving");
  assert.match(broken.problem!, new RegExp(`request_bot_token with app ${app.id}`));
  await gateways.reconcile();
  assert.deepEqual(gateways.connected, []);

  // The owner pastes a new token (on whichever node served them: it's in Postgres); the holder's next reconcile
  // connects it, and the app shows healthy again.
  fakes.apps.delete(app.token);
  app.token = `${app.token.slice(0, -1)}9`;
  fakes.apps.set(app.token, app);
  await apps.connect(ANA, app.token, app.id);
  assert.equal((await health()).messages, "connecting");
  await gateways.reconcile();
  await gateway.until(() => mine().length === 1 && live(mine()[0]!));
  await message(mine()[0]!);
  await eventually(async () => (await health()).messages === "arriving");
  assert.equal((await health()).problem, undefined);
});

test("a node restart: the next holder resumes the session and misses nothing", { skip, timeout: 30_000 }, async () => {
  const { holder, mine, live, health, events } = await setup();
  const first = holder();
  await first.reconcile();
  await gateway.until(() => mine().length === 1 && live(mine()[0]!));
  const session = gateway.sessionOf(mine()[0]!)!;
  await first.handoff();
  const id = snowflake();
  gateway.dispatchTo(session, "MESSAGE_CREATE", { id, channel_id: CHANNEL, guild_id: GUILD, author: USER, content: "while restarting" });
  const next = holder();
  await next.reconcile();
  await gateway.until(() => mine().length === 2 && live(mine()[1]!));
  assert.equal(mine()[1]!.received.find(p => p.op === 6)?.d.session_id, session);
  await until(() => events.some(event => event.message.id === id));
  await eventually(async () => (await health()).messages === "arriving");
});
