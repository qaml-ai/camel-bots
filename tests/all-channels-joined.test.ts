// A bot under its own app goes into every channel of a server its app joins (Binding.joined, src/discord/directory.ts
// `bindJoined`; the app's GUILD_CREATE in src/discord/app-gateways.ts), as most Discord bots do: the directories keep
// it apart from an owner's picks, the gateway places it once per stay (app_guilds.placed), routing hears every channel
// there (ones made later too), its owner's channels and removals are kept, and `placeUnplaced` gives every server an
// own app was in with no binding the same, once, logged.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { BotEvent } from "../src/types.ts";
import { ALL_CHANNELS, MemoryBotDirectory, hears, type BotDirectory } from "../src/discord/directory.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { AppGateways, DiscordApps, LocalTokenVault } from "../src/discord/index.ts";
import { placeUnplaced } from "../src/discord/guilds.ts";
import { FakeApps, FakeGateway, FakeRest, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const ANA = "300000000000000001";
const BO = { id: "300000000000000002", username: "bo", global_name: "Bo" };
const GUILD = "100000000000000001";
const GENERAL = "200000000000000001";
const GAMES = "200000000000000002";
/** A channel made after the app joined, and a thread in it. */
const LATER = "200000000000000050";
const LATER_THREAD = "200000000000000051";

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
after(() => pg?.close());

const implementations: Array<[string, () => BotDirectory, string | false]> = [
  ["memory", () => new MemoryBotDirectory(), false],
  ["postgres", () => new PgBotDirectory(pg!.db), skip],
];

let n = 0;
for (const [label, make, skipped] of implementations) {
  test(`${label}: joining puts an own-app bot in every channel, never over its owner's channels, and a pick replaces it`, { skip: skipped }, async () => {
    const d = make();
    const k = ++n;
    const id = (prefix: string) => `${prefix}${k}${label[0]}`;
    const guild = (i: number) => `1000000000008${String(k).padStart(3, "0")}${i}${label === "memory" ? 1 : 2}`;
    const [bot, shared] = [id("own"), id("shared")];
    const app = `70000000000000${String(k).padStart(3, "0")}${label === "memory" ? 1 : 2}`;
    if (label === "postgres") {
      await pg!.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [ANA]);
      await pg!.db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'Own', 'k', 't', 'ready')", [app, ANA]);
    }
    await d.upsertBot({ id: bot, name: bot });
    await d.setApp(bot, app);
    await d.upsertBot({ id: shared, name: shared });

    // A new server: every channel, marked as the join's.
    assert.equal(await d.bindJoined(bot, guild(1)), true);
    assert.deepEqual(await d.binding(bot, guild(1)), { channels: [], all: true, joined: true });
    assert.deepEqual(await d.allChannelGuilds(bot), [guild(1)]);
    // In the server, so the host lets it manage roles and members there (GateX's /verify failed with "a bot moderates
    // and manages roles only in servers it is added to" in the servers people added it to).
    assert.deepEqual(await d.botGuilds(bot), [guild(1)]);
    // It hears every channel there, as an owner's All channels does.
    for (const channel of [GENERAL, LATER]) assert.equal(hears(await d.binding(bot, guild(1)), channel), true);
    // Again: nothing changes (a binding is there).
    assert.equal(await d.bindJoined(bot, guild(1)), false);
    // A server where its owner picked channels, or every channel: kept as they are.
    await d.bind(bot, guild(2), [GAMES]);
    assert.equal(await d.bindJoined(bot, guild(2)), false);
    assert.deepEqual(await d.binding(bot, guild(2)), { channels: [GAMES], all: false });
    await d.bind(bot, guild(3), ALL_CHANNELS);
    assert.equal(await d.bindJoined(bot, guild(3)), false);
    assert.deepEqual(await d.binding(bot, guild(3)), { channels: [], all: true });
    // A bot on the shared app never joins this way (camel's app joining says nothing about which bot).
    assert.equal(await d.bindJoined(shared, guild(4)), false);
    assert.equal(await d.binding(shared, guild(4)), null);
    // Channels picked replace the join's every channel; every channel picked by the owner isn't the join's.
    await d.bind(bot, guild(1), [GENERAL]);
    assert.deepEqual(await d.binding(bot, guild(1)), { channels: [GENERAL], all: false });
    await d.bind(bot, guild(1), ALL_CHANNELS);
    assert.deepEqual(await d.binding(bot, guild(1)), { channels: [], all: true });
    // The install's every channel (a voice bot) is never the join's too.
    await d.bind(bot, guild(5), ALL_CHANNELS, { auto: true, joined: true });
    assert.deepEqual(await d.binding(bot, guild(5)), { channels: [], all: true, auto: true });
    // Taken out: no binding.
    await d.bindJoined(bot, guild(6));
    await d.unbind(bot, guild(6));
    assert.equal(await d.binding(bot, guild(6)), null);
  });
}

// The gateway: an own app joining servers, with Discord faked at its HTTP and WebSocket boundaries.
const rest = await new FakeRest().start();
const gateway = await new FakeGateway().start();
gateway.heartbeatInterval = 3_600_000;
const fakes = new FakeApps();
rest.handler = req => req.path === "/gateway/bot"
  ? { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } } }
  : fakes.handle(req);
after(() => Promise.all([rest.stop(), gateway.stop()]));
beforeEach(async () => {
  if (!pg) return;
  await pg.db.query("delete from discord_bots");
  await pg.db.query("delete from discord_apps");
  await pg.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [ANA]);
});

const eventually = async (check: () => Promise<boolean>, what = "the condition") => {
  for (const deadline = Date.now() + 5000; !(await check());) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

/** An own app serving `mochi`, connected, with what its gateway dispatched to the bot and a way to send it events. */
async function connected(setup: (directory: PgBotDirectory, app: string) => Promise<void> = async () => {}) {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", app.id);
  await directory.setManifest("mochi", { members: true, reactions: true } as never);
  await setup(directory, app.id);
  const events: BotEvent[] = [];
  const errors: unknown[] = [];
  const gateways = new AppGateways({ apps, directory, dispatch: event => { events.push(event); }, intervalMs: 60_000, retryMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: error => errors.push(error) });
  after(() => gateways.stop());
  await gateways.reconcile();
  await gateway.until(() => gateway.connections.some(c => c.received.some(p => p.op === 2 && p.d.token === app.token)));
  const conn = gateway.connections.find(c => c.received.some(p => p.op === 2 && p.d.token === app.token))!;
  const send = (type: string, data: unknown) => gateway.dispatch(conn, gateway.sessionOf(conn)!, type, data);
  const placed = async (guild: string) => (await pg!.db.query("select placed from app_guilds where app = $1 and guild = $2", [app.id, guild])).rows[0]?.placed as boolean | undefined;
  const join = async (guild: string, channels = [GENERAL, GAMES]) => {
    send("GUILD_CREATE", { id: guild, name: "Cafe", member_count: 3, channels: channels.map(id => ({ id, type: 0, guild_id: guild })), members: [], roles: [] });
    await eventually(async () => (await placed(guild)) === true, `${guild} placed`);
  };
  /** Whether the bot heard a message from Bo in `channel`: its event, or none by a marker sent after it and a grace. */
  const said = async (channel: string, content = "hello all", guild = GUILD) => {
    const id = snowflake();
    const heard = () => events.some(e => e.kind === "message" && e.message.id === id);
    send("MESSAGE_CREATE", { id, channel_id: channel, guild_id: guild, author: BO, content, mentions: [] });
    // A marker after it, in its DM (always heard): messages are handled side by side, so a grace after it too.
    const marker = snowflake();
    send("MESSAGE_CREATE", { id: marker, channel_id: "200000000000000099", author: BO, content: "marker", mentions: [] });
    await eventually(async () => heard() || events.some(e => e.kind === "message" && e.message.id === marker), "the message or the marker");
    if (!heard()) await new Promise(resolve => setTimeout(resolve, 300));
    return heard() ? 1 : 0;
  };
  return { directory, app: app.id, send, join, said, placed, events, errors };
}

test("an own app joining a server: its bot hears every channel there with no setup, ones made later and their threads too", { skip, timeout: 60_000 }, async () => {
  const { directory, send, join, said, events, errors } = await connected();
  await join(GUILD);
  assert.deepEqual(await directory.binding("mochi", GUILD), { channels: [], all: true, joined: true });
  // Plain messages in any channel (not only ones that mention it), a channel made later, and a thread in it.
  assert.equal(await said(GENERAL), 1);
  assert.equal(await said(GAMES), 1);
  send("CHANNEL_CREATE", { id: LATER, type: 0, guild_id: GUILD });
  send("THREAD_CREATE", { id: LATER_THREAD, type: 11, guild_id: GUILD, parent_id: LATER });
  assert.equal(await said(LATER), 1);
  assert.equal(await said(LATER_THREAD), 1);
  // Its code still decides what to answer: a message not for it says so.
  const plain = events.find(e => e.kind === "message" && e.channel === GENERAL);
  assert.equal(plain?.kind === "message" && plain.message.mentionsBot, false);
  // Server-wide events need it in the server: a member joining reaches it (a welcome bot works out of the box).
  send("GUILD_MEMBER_ADD", { guild_id: GUILD, user: { id: "300000000000000077", username: "cy" }, joined_at: new Date().toISOString(), roles: [] });
  await eventually(async () => events.some(e => e.kind === "member"), "the member event");
  // A server it isn't in hears nothing but what is addressed to it.
  assert.equal(await said(GENERAL, "hello all", "100000000000000555"), 0);
  assert.deepEqual(errors, []);
});

test("a server where its owner picked channels keeps them; one its owner took it out of stays out until the app joins again", { skip, timeout: 60_000 }, async () => {
  const OTHER_GUILD = "100000000000000002";
  const { directory, app, send, join, said, placed, errors } = await connected(async d => d.bind("mochi", GUILD, [GAMES]));
  // Picked before the app's GUILD_CREATE (camel's install page, say): kept.
  await join(GUILD);
  assert.deepEqual(await directory.binding("mochi", GUILD), { channels: [GAMES], all: false });
  assert.equal(await said(GENERAL), 0, "a channel it wasn't picked for");
  assert.equal(await said(GAMES), 1);

  await join(OTHER_GUILD);
  assert.deepEqual(await directory.binding("mochi", OTHER_GUILD), { channels: [], all: true, joined: true });
  // Its owner takes it out (uninstall "all"): a later session's GUILD_CREATE (every reconnect sends one) leaves it out.
  await directory.unbind("mochi", OTHER_GUILD);
  // Each written in turn: the gateway writes a server's events as they come, not waiting for the one before.
  const named = async (name: string) => (await pg!.db.query("select name from app_guilds where app = $1 and guild = $2", [app, OTHER_GUILD])).rows[0]?.name === name;
  send("GUILD_CREATE", { id: OTHER_GUILD, name: "Cafe 2", member_count: 4, channels: [], members: [], roles: [] });
  await eventually(() => named("Cafe 2"), "the GUILD_CREATE");
  send("GUILD_UPDATE", { id: OTHER_GUILD, name: "Cafe two" });
  await eventually(() => named("Cafe two"), "the GUILD_UPDATE");
  assert.equal(await directory.binding("mochi", OTHER_GUILD), null);
  assert.equal(await said(GENERAL, "hello all", OTHER_GUILD), 0);
  // Removed from the server, then added again: a new stay, so every channel again.
  send("GUILD_DELETE", { id: OTHER_GUILD });
  await eventually(async () => (await placed(OTHER_GUILD)) === false, "the removal");
  await join(OTHER_GUILD);
  assert.deepEqual(await directory.binding("mochi", OTHER_GUILD), { channels: [], all: true, joined: true });
  assert.deepEqual(errors, []);
});

test("an outage's GUILD_CREATE places nothing; a channel its app can't view stays quiet and is no problem to fix", { skip, timeout: 60_000 }, async () => {
  const HIDDEN = "200000000000000007";
  const { directory, app, send, placed, said, errors } = await connected();
  send("GUILD_CREATE", { id: "100000000000000003", unavailable: true });
  // Discord sends an app a channel its role can't view obfuscated (CHANNEL_OBFUSCATED), and nothing from it after.
  send("GUILD_CREATE", {
    id: GUILD, name: "Cafe", member_count: 3, members: [], roles: [],
    channels: [{ id: GENERAL, type: 0, guild_id: GUILD, name: "general" }, { id: HIDDEN, type: 0, guild_id: GUILD, name: "___hidden___", flags: 1 << 17 }],
  });
  await eventually(async () => (await placed(GUILD)) === true, "placed");
  assert.equal(await directory.binding("mochi", "100000000000000003"), null);
  assert.deepEqual(await directory.binding("mochi", GUILD), { channels: [], all: true, joined: true });
  assert.equal(await said(GENERAL), 1);
  // Its owner picked no channel there, so the watcher's hidden_channels has nothing for them to fix.
  const hidden = await pg!.db.query("select channel from discord_hidden_channels where app = $1", [app]);
  assert.deepEqual(hidden.rows, []);
  assert.deepEqual(errors, []);
});

test("placeUnplaced: servers own apps were in with no binding get every channel, each logged; owners' picks and removals stay; twice or at once binds once", { skip }, async () => {
  const db = pg!.db;
  const directory = new PgBotDirectory(db);
  await db.query("delete from ops_events where kind = 'bot_bound'");
  const [own, idle, other] = ["700000000000000011", "700000000000000012", "700000000000000013"];
  for (const app of [own, idle, other]) {
    await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'App', 'k', 't', 'ready')", [app, ANA]);
  }
  await directory.upsertBot({ id: "tally", name: "tally" });
  await directory.setApp("tally", own);
  await directory.upsertBot({ id: "rex", name: "rex" });
  await directory.setApp("rex", other);
  await directory.upsertBot({ id: "pip", name: "pip" });
  const [unbound, picked, everyChannel, left, idleServer, removed, racing] =
    ["100000000000000101", "100000000000000102", "100000000000000103", "100000000000000104", "100000000000000105", "100000000000000106", "100000000000000107"];
  for (const [app, guild, installed] of [[own, unbound, true], [own, picked, true], [own, everyChannel, true], [own, left, false], [idle, idleServer, true], [own, removed, true], [other, unbound, true], [other, racing, true]] as const) {
    await db.query("insert into app_guilds (app, guild, name, installed) values ($1, $2, 'S', $3)", [app, guild, installed]);
  }
  await directory.bind("tally", picked, [GAMES]);
  await directory.bind("tally", everyChannel, ALL_CHANNELS);
  await directory.bind("pip", unbound, [GENERAL]);
  // Added there before (bots.ts records bot_bound), and taken out by its owner since: it stays out.
  await db.query("insert into ops_events (kind, subject, detail) values ('bot_bound', 'tally', $1)", [JSON.stringify({ owner: ANA, guild: removed })]);

  const logged: string[] = [];
  const log = console.log;
  console.log = (line?: unknown) => { if (typeof line === "string" && line.includes('"auto_bound')) logged.push(line); else log(line); };
  try {
    // A GUILD_CREATE handled while it runs (the gateway's bindJoined): one binding, logged once.
    const [first, joined] = await Promise.all([placeUnplaced(db, directory), directory.bindJoined("rex", racing)]);
    assert.equal(first.bound + (joined ? 1 : 0), 3, JSON.stringify(first));
    assert.equal(first.skipped, 1);
    // Again (another node starting): nothing left to do.
    assert.deepEqual(await placeUnplaced(db, directory), { bound: 0, skipped: 0, kept: 0 });
  } finally {
    console.log = log;
  }
  const { rows } = await db.query("select bot, guild, channels, all_channels, all_joined from discord_bindings where bot in ('tally', 'rex', 'pip') order by bot, guild");
  assert.deepEqual(rows.map(r => [r.bot, r.guild, r.channels, r.all_channels, r.all_joined]), [
    ["pip", unbound, [GENERAL], false, false],
    ["rex", unbound, [], true, true],
    ["rex", racing, [], true, true],
    ["tally", unbound, [], true, true],
    ["tally", picked, [GAMES], false, false],
    ["tally", everyChannel, [], true, false],
  ]);
  const backfilled = logged.map(line => JSON.parse(line)).filter(entry => entry.type === "auto_bound").map(entry => [entry.bot, entry.guild, entry.reason]);
  for (const pair of [["tally", unbound, "backfill"], ["rex", unbound, "backfill"]]) assert.ok(backfilled.some(entry => JSON.stringify(entry) === JSON.stringify(pair)), JSON.stringify(backfilled));
  assert.ok(backfilled.filter(([bot, guild]) => bot === "rex" && guild === racing).length <= 1);
  assert.ok(logged.some(line => line.includes('"auto_bound_skipped"') && line.includes(removed)));
  const placed = (await db.query("select app, guild, placed from app_guilds where app = any($1) order by app, guild", [[own, idle, other]])).rows.map(r => [r.app, r.guild, r.placed]);
  assert.deepEqual(placed, [
    [own, unbound, true], [own, picked, true], [own, everyChannel, true], [own, left, false], [own, removed, true],
    // No bot on it yet: a bot moved onto it later gets every channel at its next GUILD_CREATE.
    [idle, idleServer, false],
    [other, unbound, true], [other, racing, true],
  ]);
});
