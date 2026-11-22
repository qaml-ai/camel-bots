// Bring-your-own apps' gateway connections (src/discord/app-gateways.ts) and their message routing: one connection per
// ready app serving a bot, intents from its flags, presence, reconnects on a new token, 4004 and 4014.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { avatarUrl } from "../src/discord/api.ts";
import { randomBytes } from "node:crypto";
import type { MessageEvent } from "../src/types.ts";
import { AppGateways, BotRoles, DiscordApps, OVER_GATEWAY, appIntents, Intents, LocalTokenVault, MemoryBotDirectory, MemoryGatewayState, PgBotDirectory, routeAppMessage } from "../src/discord/index.ts";
import { FakeApps, FakeGateway, FakeRest, snowflake, until } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";
import { recordUnheard } from "../src/discord/reach.ts";
import { appHealth } from "../src/api/apps.ts";

const ANA = "300000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";
const OTHER = "200000000000000002";
const THREAD = "200000000000000003";
const USER = { id: "300000000000000005", username: "ana", global_name: "Ana" };

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
const rest = await new FakeRest().start();
const gateway = await new FakeGateway().start();
// No heartbeats here (the first would come within the hour): at the fake's usual 50 ms, a runner stalled that long has
// the client beat again before it reads the ack, take the connection for a zombie and resume on a new one, and these
// tests follow the connection an app identified on. discord-gateway.test.ts covers heartbeats, zombies and resumes.
gateway.heartbeatInterval = 3_600_000;
const fakes = new FakeApps();
rest.handler = req => req.path === "/gateway/bot"
  ? { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 } } }
  : fakes.handle(req);
after(async () => { await Promise.all([rest.stop(), gateway.stop()]); await pg?.close(); });
beforeEach(async () => {
  if (!pg) return;
  await pg.db.query("delete from discord_bots");
  await pg.db.query("delete from discord_apps");
  await pg.db.query("delete from bot_releases");
  await pg.db.query("delete from bot_versions");
  await pg.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [ANA]);
});

test("an app's messages: its bound channels and their threads, mentions, replies, its name, and DMs", async () => {
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "mochi", name: "mochi", prefix: "m!" });
  await directory.setApp("mochi", "700000000000000001");
  await directory.bind("mochi", GUILD, [CHANNEL]);
  const bot = (await directory.bot("mochi"))!;
  const appUser = "700000000000000001";
  const message = (fields: object) => ({ id: snowflake(), channel_id: OTHER, guild_id: GUILD, author: USER, content: "hello", ...fields });
  const route = (fields: object, threads?: any) => routeAppMessage(directory, bot, appUser, message(fields) as any, threads);
  const seen = async (fields: object, threads?: any) => (await route(fields, threads)).map(e => e.message.mentionsBot);

  assert.deepEqual(await seen({ channel_id: CHANNEL }), [false], "every message in a bound channel");
  assert.deepEqual(await seen({}), [], "not in other channels");
  assert.deepEqual(await seen({ content: `<@${appUser}> hi` }), [true]);
  assert.deepEqual(await seen({ mentions: [{ id: appUser, username: "mochi", bot: true }] }), [true]);
  assert.deepEqual(await seen({ message_reference: { message_id: "1" }, referenced_message: { id: "1", author: { id: appUser, username: "mochi" } } }), [true]);
  assert.deepEqual(await seen({ content: "m!roll" }), [true]);
  assert.deepEqual(await seen({ content: "Mochi, roll" }), [true]);
  assert.deepEqual(await seen({ guild_id: undefined, channel_id: "200000000000000099" }), [true], "a DM");
  assert.deepEqual(await seen({ channel_id: CHANNEL, author: { ...USER, bot: true } }), [], "never bots");
  assert.deepEqual(await seen({ channel_id: CHANNEL, webhook_id: "1" }), [], "never webhooks");
  const threads = { parentOf: async (channel: string) => channel === THREAD ? CHANNEL : null };
  assert.deepEqual(await seen({ channel_id: THREAD }, threads), [false], "a thread of a bound channel");
  // It answers to its handle and to its app's name on Discord as people type them, in any case, before a comma or a
  // colon (Latin, CJK or Arabic) or nothing else; its prefix still works.
  const called = async (content: string, appName = "Dicey Bot", as = bot) => (await routeAppMessage(directory, as, appUser, message({ content }) as any, undefined, undefined, appName)).map(e => e.message.mentionsBot);
  for (const content of ["Dicey Bot, roll", "dicey bot: roll", "DICEY BOT", "Dicey Bot , roll", "<@300000000000000009> Dicey Bot: roll", "mochi, roll", "Mochi: roll", "mochi", "m!roll"]) {
    assert.deepEqual(await called(content), [true], content);
  }
  for (const content of ["mochi roll", "dicey bot roll", "Dicey Botany", "Dicey, roll", "roll for Dicey Bot", "Dicey_Bot, roll", "mochiko, roll", "mochi_2"]) {
    assert.deepEqual(await called(content), [], content);
  }
  // A common word as its name doesn't catch ordinary messages, as its app's name or as the handle made from it.
  const named = async (handle: string) => {
    await directory.upsertBot({ id: handle, name: handle });
    return (await directory.bot(handle))!;
  };
  const [the, pebble, fallback] = [await named("the"), await named("pebble"), await named("bot")];
  for (const content of ["the cat sat", "The cat sat"]) assert.deepEqual(await called(content, "The", the), [], content);
  for (const content of ["The, roll", "the: roll", "the"]) assert.deepEqual(await called(content, "The", the), [true], content);
  assert.deepEqual(await called("pebble is cute", "Pebble", pebble), []);
  assert.deepEqual(await called("Pebble, roll", "Pebble", pebble), [true]);
  // The handle an app name with nothing Latin in it gets (bot) is no one's name: only the app's name addresses it.
  for (const content of ["bot is broken again", "bot, roll", "bot"]) assert.deepEqual(await called(content, "ナビ", fallback), [], content);
  for (const content of ["ナビ、設定", "ナビ，設定", "ナビ：設定", "ナビ: 設定"]) assert.deepEqual(await called(content, "ナビ", fallback), [true], content);
  // Names in any script, as words: "Бот" isn't the start of "Ботаника", nor "ナビ" of "ナビゲーション"; NFD and NFC are one.
  for (const [content, appName] of [["Бот, привет", "Бот"], ["مساعد، مرحبا", "مساعد"], ["Café, hi", "Café"], ["café: hi", "Café"]]) {
    assert.deepEqual(await called(content!, appName, fallback), [true], content);
  }
  for (const [content, appName] of [["Ботаника интересна", "Бот"], ["Ботаника, да", "Бот"], ["ナビゲーションの設定", "ナビ"], ["Cafés, hi", "Café"], ["مساعدة، مرحبا", "مساعد"]]) {
    assert.deepEqual(await called(content!, appName, fallback), [], content);
  }
  const event = (await route({ channel_id: CHANNEL }))[0]!;
  assert.deepEqual({ ...event, at: 0, message: { ...event.message, id: "" } }, {
    kind: "message", bot: "mochi", guild: GUILD, channel: CHANNEL, user: { id: USER.id, bot: false, name: "Ana", avatar: avatarUrl(USER) }, at: 0, message: { id: "", content: "hello", mentionsBot: false },
  });
});

test("one connection per ready app serving a bot, following its token, intents, presence and bot", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const vault = new LocalTokenVault(randomBytes(32));
  const apps = new DiscordApps({ db: pg!.db, vault, publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const one = fakes.add({ owner: ANA, flags: 0 });
  const two = fakes.add({ owner: ANA, flags: (1 << 19) | (1 << 15) });
  const idle = fakes.add({ owner: ANA });
  for (const app of [one, two, idle]) await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.upsertBot({ id: "rex", name: "rex" });
  await directory.setApp("mochi", one.id);
  await directory.setApp("rex", two.id);
  await directory.bind("mochi", GUILD, [CHANNEL]);
  await pg!.db.query("update discord_apps set activity = 'Counting sheep' where application_id = $1", [two.id]);

  const events: MessageEvent[] = [];
  const gateways = new AppGateways({ apps, directory, dispatch: event => { events.push(event as MessageEvent); }, intervalMs: 60_000, retryMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {} });
  after(() => gateways.stop());
  const identifies = () => gateway.connections.flatMap(c => c.received.filter(p => p.op === 2).map(p => ({ conn: c, d: p.d })));
  const identified = (token: string) => identifies().filter(i => i.d.token === token);
  const before = gateway.connections.length;
  await gateways.reconcile();
  await gateway.until(() => identified(one.token).length === 1 && identified(two.token).length === 1);
  assert.deepEqual(gateways.connected.sort(), [one.id, two.id].sort(), "an app serving no bot stays offline");
  assert.equal(identified(idle.token).length, 0);
  const first = identified(one.token)[0]!.d;
  assert.equal(first.intents & Intents.MESSAGE_CONTENT, 0, "no message content without the intent");
  assert.equal(first.intents & Intents.GUILD_MESSAGES, Intents.GUILD_MESSAGES);
  assert.deepEqual(first.presence?.activities ?? [], []);
  const second = identified(two.token)[0]!.d;
  assert.equal(second.intents & Intents.MESSAGE_CONTENT, Intents.MESSAGE_CONTENT);
  // Server Members when its flags have it; reactions always.
  assert.equal(second.intents & Intents.GUILD_MEMBERS, Intents.GUILD_MEMBERS);
  assert.equal(first.intents & Intents.GUILD_MEMBERS, 0);
  assert.equal(first.intents & Intents.GUILD_MESSAGE_REACTIONS, Intents.GUILD_MESSAGE_REACTIONS);
  assert.deepEqual(second.presence.activities, [{ name: "Custom Status", type: 4, state: "Counting sheep" }]);
  assert.equal(gateway.connections.length - before, 2);

  // A message on mochi's app goes to mochi.
  const conn = identified(one.token)[0]!.conn;
  gateway.dispatch(conn, gateway.sessionOf(conn)!, "MESSAGE_CREATE", { id: snowflake(), channel_id: CHANNEL, guild_id: GUILD, author: USER, content: "hi" });
  await until(() => events.length === 1);
  assert.equal(events[0]!.bot, "mochi");
  // Addressed by its app's name on Discord, kept up to date as the app is renamed (no reconnect for that).
  await pg!.db.query("update discord_apps set name = 'Dicey Bot' where application_id = $1", [one.id]);
  await gateways.reconcile();
  gateway.dispatch(conn, gateway.sessionOf(conn)!, "MESSAGE_CREATE", { id: snowflake(), channel_id: OTHER, guild_id: GUILD, author: USER, content: "dicey bot, roll" });
  await until(() => events.length === 2);
  assert.deepEqual([events[1]!.bot, events[1]!.message.mentionsBot], ["mochi", true]);
  assert.equal(identified(one.token).length, 1);

  // A new custom status is sent in place.
  await pg!.db.query("update discord_apps set activity = 'Napping' where application_id = $1", [one.id]);
  await gateways.reconcile();
  await gateway.until(() => conn.received.some(p => p.op === 3));
  assert.deepEqual(conn.received.find(p => p.op === 3).d.activities, [{ name: "Custom Status", type: 4, state: "Napping" }]);
  // So is a change to any other part of the presence: its status alone, then its type and link.
  const updates = () => conn.received.filter(p => p.op === 3).map(p => p.d);
  await pg!.db.query("update discord_apps set presence_status = 'dnd' where application_id = $1", [one.id]);
  await gateways.reconcile();
  await gateway.until(() => updates().length === 2);
  assert.deepEqual(updates()[1], { since: null, status: "dnd", afk: false, activities: [{ name: "Custom Status", type: 4, state: "Napping" }] });
  await pg!.db.query("update discord_apps set activity_type = 'streaming', activity_url = 'https://twitch.tv/kit' where application_id = $1", [one.id]);
  await gateways.reconcile();
  await gateway.until(() => updates().length === 3);
  assert.deepEqual(updates()[2].activities, [{ name: "Napping", type: 1, url: "https://twitch.tv/kit" }]);
  await gateways.reconcile();
  assert.equal(updates().length, 3, "an unchanged presence isn't sent again");

  // A new token reconnects with it.
  fakes.apps.delete(one.token);
  one.token = `${one.token.slice(0, -1)}8`;
  fakes.apps.set(one.token, one);
  await apps.connect(ANA, one.token, one.id);
  await gateways.reconcile();
  await gateway.until(() => identified(one.token).length === 1);

  // Discord refuses the token at the gateway (4004): that generation needs a new one, and the app goes offline.
  identified(one.token)[0]!.conn.ws.close(4004);
  for (let i = 0; i < 100 && (await apps.find(one.id))!.status === "ready"; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await apps.find(one.id))!.status, "needs_token");
  // Asked at once whether it was deleted on Discord (a reset token looks the same): it's still there, so needs_token.
  await until(() => rest.requests.some(request => request.path === `/applications/${one.id}/rpc`));
  assert.equal((await apps.find(one.id))!.status, "needs_token");
  await gateways.reconcile();
  assert.deepEqual(gateways.connected, [two.id]);

  // Discord refuses a privileged intent (4014) while it asked for Server Members: the app is recorded without that
  // one (whatever its flags say) and reconnects without it, Message Content kept.
  identified(two.token)[0]!.conn.ws.close(4014);
  for (let i = 0; i < 100 && (await apps.find(two.id))!.flags !== 1 << 19; i++) await new Promise(resolve => setTimeout(resolve, 20));
  await gateways.reconcile();
  await gateway.until(() => identified(two.token).length === 2);
  assert.equal(identified(two.token)[1]!.d.intents & Intents.GUILD_MEMBERS, 0);
  assert.equal(identified(two.token)[1]!.d.intents & Intents.MESSAGE_CONTENT, Intents.MESSAGE_CONTENT);

  // Then Message Content (4014): the app is recorded without it and reconnects without it.
  two.flags = 0;
  identified(two.token)[1]!.conn.ws.close(4014);
  for (let i = 0; i < 100 && (await apps.find(two.id))!.flags !== 0; i++) await new Promise(resolve => setTimeout(resolve, 20));
  await gateways.reconcile();
  await gateway.until(() => identified(two.token).length === 3);
  assert.equal(identified(two.token)[2]!.d.intents & Intents.MESSAGE_CONTENT, 0);

  // Its bot moves back to the shared app: the app goes offline.
  await directory.setApp("rex", null);
  await gateways.reconcile();
  assert.deepEqual(gateways.connected, []);
});

test("Server Members switched on in the portal after the app connected: the next check reads it and the app reconnects with it (#515)", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA, flags: 1 << 19 });
  await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "greeter", name: "greeter" });
  await directory.setApp("greeter", app.id);
  const gateways = new AppGateways({ apps, directory, dispatch: () => {}, intervalMs: 60_000, retryMs: 0, checkMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {} });
  after(() => gateways.stop());
  const identified = () => gateway.connections.flatMap(c => c.received.filter(p => p.op === 2 && p.d.token === app.token).map(p => p.d));
  await gateways.reconcile();
  await gateway.until(() => identified().length === 1);
  assert.equal(identified()[0].intents & Intents.GUILD_MEMBERS, 0);

  // Its owner switches Server Members on in the Developer Portal (Discord sets the limited flag); nobody re-checks the app.
  app.flags |= 1 << 15;
  for (let i = 0; i < 100 && (await apps.find(app.id))!.flags !== app.flags; i++) {
    await gateways.reconcile();
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal((await apps.find(app.id))!.flags, app.flags);
  await gateways.reconcile();
  await gateway.until(() => identified().length === 2);
  assert.equal(identified()[1].intents & Intents.GUILD_MEMBERS, Intents.GUILD_MEMBERS);
});

test("its owner's messages where its bot isn't added are recorded as unheard: ids and a time, never the message", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", app.id);
  await directory.bind("mochi", GUILD, [CHANNEL]);
  const events: MessageEvent[] = [];
  const unheard: string[][] = [];
  let written = 0;
  const gateways = new AppGateways({
    apps, directory, dispatch: event => { events.push(event as MessageEvent); },
    unheard: async (bot, guild, channel) => { unheard.push([bot, guild, channel]); await recordUnheard(pg!.db, bot, guild, channel); written++; },
    intervalMs: 60_000, retryMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {},
  });
  after(() => gateways.stop());
  await gateways.reconcile();
  await gateway.until(() => gateway.connections.some(c => c.received.some(p => p.op === 2 && p.d.token === app.token)));
  const conn = gateway.connections.find(c => c.received.some(p => p.op === 2 && p.d.token === app.token))!;
  const send = (fields: object) => gateway.dispatch(conn, gateway.sessionOf(conn)!, "MESSAGE_CREATE", { id: snowflake(), guild_id: GUILD, content: "secret words", ...fields });
  const OWNER = { id: ANA, username: "ana" };

  send({ channel_id: OTHER, author: USER });
  send({ channel_id: OTHER, author: { ...OWNER, bot: true } });
  send({ channel_id: OTHER, author: OWNER, webhook_id: "1" });
  send({ channel_id: CHANNEL, author: OWNER });
  await until(() => events.length === 1);
  send({ channel_id: OTHER, author: OWNER, content: `<@${app.botUserId}> hi` });
  await until(() => events.length === 2);
  assert.deepEqual(unheard, [], "someone else's, a bot's, a webhook's, its own channel's and a mention aren't");
  send({ channel_id: OTHER, author: OWNER });
  send({ channel_id: "200000000000000077", guild_id: "100000000000000077", author: OWNER });
  await until(() => unheard.length === 2);
  // Each message is handled as it comes, so the two may finish in either order.
  assert.deepEqual(unheard.sort(), [["mochi", GUILD, OTHER], ["mochi", "100000000000000077", "200000000000000077"]].sort());
  // A call is noted before its row is written: wait for both rows before reading them.
  await until(() => written === 2);
  const { rows } = await pg!.db.query("select * from bot_unheard_channels where bot = 'mochi' order by channel");
  assert.deepEqual(rows.map(row => [row.guild, row.channel]), [[GUILD, OTHER], ["100000000000000077", "200000000000000077"]]);
  assert.ok(!JSON.stringify(rows).includes("secret"));
});

test("an app's servers are kept from its GUILD_CREATE, GUILD_UPDATE and GUILD_DELETE; an outage isn't a removal", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", app.id);
  // GUILDS is among the intents an own app asks for, whatever its flags: without it no GUILD_CREATE comes.
  assert.equal(appIntents(0) & Intents.GUILDS, Intents.GUILDS);
  const errors: unknown[] = [];
  const gateways = new AppGateways({ apps, directory, dispatch: () => {}, intervalMs: 60_000, retryMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: error => errors.push(error) });
  after(() => gateways.stop());
  await gateways.reconcile();
  await gateway.until(() => gateway.connections.some(c => c.received.some(p => p.op === 2 && p.d.token === app.token)));
  const conn = gateway.connections.find(c => c.received.some(p => p.op === 2 && p.d.token === app.token))!;
  const send = (type: string, data: unknown) => gateway.dispatch(conn, gateway.sessionOf(conn)!, type, data);
  const row = async (guild: string) => (await pg!.db.query("select * from app_guilds where app = $1 and guild = $2", [app.id, guild])).rows[0];
  const eventually = async (check: () => Promise<boolean>) => {
    for (const deadline = Date.now() + 5000; !(await check());) {
      if (Date.now() > deadline) throw new Error("timed out");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };

  send("GUILD_CREATE", {
    id: GUILD, name: "Cafe", member_count: 42, preferred_locale: "de", features: ["COMMUNITY"], premium_tier: 1, owner_id: ANA,
    joined_at: "2026-09-01T08:00:00.000000+00:00", channels: [{ id: CHANNEL, type: 0, guild_id: GUILD }], members: [], roles: [],
  });
  await eventually(async () => !!(await row(GUILD)));
  const created = await row(GUILD);
  assert.deepEqual([created.name, created.installed, created.member_count, created.locale, created.features, created.boost_tier, created.owner_id, created.joined_at.toISOString()],
    ["Cafe", true, 42, "de", ["COMMUNITY"], 1, ANA, "2026-09-01T08:00:00.000Z"]);
  send("GUILD_UPDATE", { id: GUILD, name: "Café", preferred_locale: "fr", features: ["COMMUNITY", "VERIFIED"], premium_tier: 2, owner_id: "300000000000000077" });
  await eventually(async () => (await row(GUILD)).name === "Café");
  const updated = await row(GUILD);
  assert.deepEqual([updated.locale, updated.features, updated.boost_tier, updated.owner_id, updated.member_count, updated.joined_at.toISOString()],
    ["fr", ["COMMUNITY", "VERIFIED"], 2, "300000000000000077", 42, "2026-09-01T08:00:00.000Z"], "what GUILD_UPDATE leaves out is kept");

  // An outage: still installed. A GUILD_CREATE marked unavailable writes nothing either.
  send("GUILD_DELETE", { id: GUILD, unavailable: true });
  send("GUILD_CREATE", { id: "100000000000000002", unavailable: true });
  // Then the bot is removed from the server; one it had no row for gets one, not installed (a refresh then knows).
  send("GUILD_DELETE", { id: "100000000000000003" });
  send("GUILD_DELETE", { id: GUILD });
  await eventually(async () => (await row(GUILD)).installed === false && !!(await row("100000000000000003")));
  assert.equal(await row("100000000000000002"), undefined);
  assert.equal((await row("100000000000000003")).installed, false);
  // And back: installed again, its details kept.
  send("GUILD_CREATE", { id: GUILD, name: "Café", member_count: 40 });
  await eventually(async () => (await row(GUILD)).installed === true);
  assert.deepEqual([(await row(GUILD)).member_count, (await row(GUILD)).locale], [40, "fr"]);
  assert.deepEqual(errors, []);
});

test("a bot whose released code has no message handler gets no message, so no inbox row; where it isn't added is unheard as before", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", app.id);
  await directory.bind("mochi", GUILD, [CHANNEL]);
  /** Release `version` with `handlers` (null: a version made before they were kept): what its gateway routes by. */
  const release = async (version: number, handlers: string[] | null) => {
    await pg!.db.query("insert into bot_versions (bot, version, script, manifest, handlers) values ('mochi', $1, '', '{}', $2) on conflict do nothing", [version, handlers]);
    await pg!.db.query("insert into bot_releases (bot, version) values ('mochi', $1) on conflict (bot) do update set version = excluded.version", [version]);
  };
  const inboxed: Array<{ key: string; bots: string[] }> = [];
  const unheard: string[][] = [];
  const gateways = new AppGateways({
    apps, directory, dispatch: () => { throw new Error("the inbox takes them"); },
    inbox: async (key, events) => { inboxed.push({ key, bots: events.map(event => event.bot) }); },
    unheard: async (bot, guild, channel) => { unheard.push([bot, guild, channel]); },
    intervalMs: 60_000, retryMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {},
  });
  after(() => gateways.stop());
  await gateways.reconcile();
  await gateway.until(() => gateway.connections.some(c => c.received.some(p => p.op === 2 && p.d.token === app.token)));
  const conn = gateway.connections.find(c => c.received.some(p => p.op === 2 && p.d.token === app.token))!;
  const send = (fields: object) => gateway.dispatch(conn, gateway.sessionOf(conn)!, "MESSAGE_CREATE", { id: snowflake(), guild_id: GUILD, content: "hi", ...fields });
  const OWNER = { id: ANA, username: "ana" };

  // A release with a message handler hears its channel, and so does one whose handlers aren't known (as before).
  await release(1, ["message", "command"]);
  send({ channel_id: CHANNEL, author: USER });
  await until(() => inboxed.length === 1);
  await release(2, null);
  send({ channel_id: CHANNEL, author: USER });
  await until(() => inboxed.length === 2);
  // One of slash commands only: its channel, a mention, a DM would run nothing, so they aren't written.
  await release(3, ["command"]);
  send({ channel_id: CHANNEL, author: USER });
  send({ channel_id: OTHER, author: USER, content: `<@${app.botUserId}> hi` });
  send({ channel_id: "400000000000000001", guild_id: undefined, author: USER });
  // Its owner where it isn't added: unheard, as before.
  send({ channel_id: OTHER, author: OWNER });
  await until(() => unheard.length === 1);
  // (Once the messages being handled are done.)
  await gateways.handoff();
  await gateways.settled();
  assert.deepEqual(unheard, [["mochi", GUILD, OTHER]]);
  assert.deepEqual(inboxed.map(entry => entry.bots), [["mochi"], ["mochi"]]);
});

test("a bot that takes only messages addressed to it gets no event, so no inbox row, for others; they aren't unheard either", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", app.id);
  await directory.bind("mochi", GUILD, [CHANNEL]);
  await pg!.db.query("insert into bot_versions (bot, version, script, manifest, handlers) values ('mochi', 1, '', '{}', $1)", [["message"]]);
  await pg!.db.query("insert into bot_releases (bot, version) values ('mochi', 1)");
  await directory.setManifest("mochi", { messageEvents: "addressed" });
  const inboxed: Array<{ bot: string; mentionsBot: boolean }> = [];
  const unheard: string[][] = [];
  const gateways = new AppGateways({
    apps, directory, dispatch: () => { throw new Error("the inbox takes them"); },
    inbox: async (_key, events) => { inboxed.push(...events.map(event => ({ bot: event.bot, mentionsBot: (event as MessageEvent).message.mentionsBot }))); },
    unheard: async (bot, guild, channel) => { unheard.push([bot, guild, channel]); },
    intervalMs: 60_000, retryMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {},
  });
  after(() => gateways.stop());
  await gateways.reconcile();
  await gateway.until(() => gateway.connections.some(c => c.received.some(p => p.op === 2 && p.d.token === app.token)));
  const conn = gateway.connections.find(c => c.received.some(p => p.op === 2 && p.d.token === app.token))!;
  const send = (fields: object) => gateway.dispatch(conn, gateway.sessionOf(conn)!, "MESSAGE_CREATE", { id: snowflake(), guild_id: GUILD, content: "hi", ...fields });
  const OWNER = { id: ANA, username: "ana" };

  // Its channel's chatter, its owner's too: nothing written, and not unheard (it is added there).
  send({ channel_id: CHANNEL, author: USER });
  send({ channel_id: CHANNEL, author: OWNER });
  // A mention, its name, a DM: its.
  send({ channel_id: CHANNEL, author: USER, content: `<@${app.botUserId}> hi` });
  send({ channel_id: OTHER, author: USER, content: "mochi, hi" });
  send({ channel_id: "400000000000000001", guild_id: undefined, author: USER });
  // Its owner where it isn't added: unheard, as before.
  send({ channel_id: OTHER, author: OWNER });
  await until(() => inboxed.length === 3 && unheard.length === 1);
  await gateways.handoff();
  await gateways.settled();
  assert.deepEqual(inboxed, [{ bot: "mochi", mentionsBot: true }, { bot: "mochi", mentionsBot: true }, { bot: "mochi", mentionsBot: true }]);
  assert.deepEqual(unheard, [["mochi", GUILD, OTHER]]);
});

test("a bot that takes only messages addressed to it gets one that mentions its role, through the app's own token, and none for another role", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "warden", name: "warden" });
  await directory.setApp("warden", app.id);
  await directory.bind("warden", GUILD, [CHANNEL]);
  await pg!.db.query("insert into bot_versions (bot, version, script, manifest, handlers) values ('warden', 1, '', '{}', $1)", [["message"]]);
  await pg!.db.query("insert into bot_releases (bot, version) values ('warden', 1)");
  await directory.setManifest("warden", { messageEvents: "addressed" });
  const ROLE = "800000000000000001";
  const MODS = "800000000000000002";
  const handler = rest.handler;
  rest.handler = req => req.path === `/guilds/${GUILD}/roles`
    ? { body: [{ id: ROLE, name: "warden", managed: true, tags: { bot_id: app.botUserId } }, { id: MODS, name: "mods" }] }
    : handler(req);
  after(() => { rest.handler = handler; });
  const inboxed: Array<{ bot: string; mentionsBot: boolean; content: string }> = [];
  const gateways = new AppGateways({
    apps, directory, dispatch: () => { throw new Error("the inbox takes them"); },
    inbox: async (_key, events) => { inboxed.push(...events.map(event => ({ bot: event.bot, mentionsBot: (event as MessageEvent).message.mentionsBot, content: (event as MessageEvent).message.content }))); },
    bots: { roles: new BotRoles() },
    intervalMs: 60_000, retryMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {},
  });
  after(() => gateways.stop());
  await gateways.reconcile();
  await gateway.until(() => gateway.connections.some(c => c.received.some(p => p.op === 2 && p.d.token === app.token)));
  const conn = gateway.connections.find(c => c.received.some(p => p.op === 2 && p.d.token === app.token))!;
  const send = (fields: object) => gateway.dispatch(conn, gateway.sessionOf(conn)!, "MESSAGE_CREATE", { id: snowflake(), guild_id: GUILD, channel_id: CHANNEL, author: USER, ...fields });
  send({ content: `<@&${MODS}> not this`, mention_roles: [MODS] });
  send({ content: `<@&${ROLE}> this`, mention_roles: [ROLE] });
  await until(() => inboxed.length === 1);
  await gateways.handoff();
  await gateways.settled();
  assert.deepEqual(inboxed, [{ bot: "warden", mentionsBot: true, content: `<@&${ROLE}> this` }]);
  const asked = rest.requests.filter(r => r.path === `/guilds/${GUILD}/roles`);
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.headers.authorization, `Bot ${app.token}`);
});

test("a drain hands each app's session off and the next holder resumes it; a token reset without a close goes needs_token", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA });
  const { generation } = await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", app.id);
  await directory.bind("mochi", GUILD, [CHANNEL]);
  const state = new MemoryGatewayState();
  const events: MessageEvent[] = [];
  const holder = (checkMs: number) => new AppGateways({
    apps, directory, dispatch: event => { events.push(event as MessageEvent); }, claim: key => state.claim(key), sessions: state,
    intervalMs: 60_000, retryMs: 0, checkMs, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {},
  });
  const sent = (conn: (typeof gateway.connections)[number], op: number) => conn.received.filter(p => p.op === op && p.d?.token === app.token);
  const mine = () => gateway.connections.filter(conn => sent(conn, 2).length || sent(conn, 6).length);

  const a = holder(60_000);
  await a.reconcile();
  // Once it has READY: asked for a heartbeat after it, the one it answers with carries the sequence it saw.
  await gateway.until(() => mine().length === 1 && sent(mine()[0]!, 2).length === 1);
  const [first] = mine();
  first!.send({ op: 1 });
  await gateway.until(() => first!.received.some(p => p.op === 1 && p.d >= 1));
  const session = gateway.sessionOf(first!)!;
  await a.handoff();
  await gateway.until(() => first!.closeCode !== undefined);
  assert.equal(first!.closeCode, 4000, "closed resumably");
  assert.equal(state.sessions.get(`app:${app.id}:${generation}:${appIntents((await apps.find(app.id))!.flags)}/0/1`)?.sessionId, session, "saved under its app, token and intents");

  // Sent while no node holds it: the next holder resumes the session, so it still reaches the bot, once.
  const away = { id: snowflake(), channel_id: CHANNEL, guild_id: GUILD, author: USER, content: "while away" };
  gateway.dispatchTo(session, "MESSAGE_CREATE", away);
  const b = holder(0);
  after(() => b.stop());
  await b.reconcile();
  await gateway.until(() => mine().length === 2 && sent(mine()[1]!, 6).length === 1);
  assert.equal(sent(mine()[1]!, 6)[0].d.session_id, session, "resumed, not identified");
  assert.equal(sent(mine()[1]!, 2).length, 0);
  await until(() => events.some(event => event.message.id === away.id));
  assert.equal(events.filter(event => event.message.id === away.id).length, 1);

  // The token is reset in the portal and Discord keeps the connection open: the token check sees the 401, the app goes
  // needs_token, and the next reconcile takes it offline.
  fakes.apps.delete(app.token);
  await b.reconcile();
  for (let i = 0; i < 100 && (await apps.find(app.id))!.status === "ready"; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await apps.find(app.id))!.status, "needs_token");
  await b.reconcile();
  assert.deepEqual(b.connected, []);
});

test("a handoff saves the session without waiting for a message still being handled; settled waits for it", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA });
  const { generation } = await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", app.id);
  await directory.bind("mochi", GUILD, [CHANNEL]);
  const state = new MemoryGatewayState();
  // The inbox answers once the bot has run the message: here, a run that takes until `finish`.
  let finish!: () => void;
  const running = new Promise<void>(resolve => { finish = resolve; });
  after(() => finish());
  const inboxed: string[] = [];
  const gateways = new AppGateways({
    apps, directory, dispatch: () => { throw new Error("the inbox takes them"); }, sessions: state,
    inbox: async key => { inboxed.push(key); await running; },
    intervalMs: 60_000, retryMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {},
  });
  after(() => gateways.stop());
  await gateways.reconcile();
  await gateway.until(() => gateway.connections.some(c => c.received.some(p => p.op === 2 && p.d.token === app.token)));
  const conn = gateway.connections.find(c => c.received.some(p => p.op === 2 && p.d.token === app.token))!;
  conn.send({ op: 1 });
  await gateway.until(() => conn.received.some(p => p.op === 1 && p.d >= 1));
  const session = gateway.sessionOf(conn)!;
  const id = snowflake();
  gateway.dispatch(conn, session, "MESSAGE_CREATE", { id, channel_id: CHANNEL, guild_id: GUILD, author: USER, content: "hi" });
  await until(() => inboxed.length === 1);

  // The bot is still running it: the handoff closes the connection and saves its session all the same, so the next
  // node can resume it now.
  await Promise.race([gateways.handoff(), new Promise((_, reject) => setTimeout(() => reject(new Error("the handoff waited for the bot's run")), 5_000))]);
  await gateway.until(() => conn.closeCode !== undefined);
  assert.equal(conn.closeCode, 4000, "closed resumably");
  assert.equal(state.sessions.get(`app:${app.id}:${generation}:${appIntents((await apps.find(app.id))!.flags)}/0/1`)?.sessionId, session, "its session saved");
  let done = false;
  const settled = gateways.settled().then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(done, false, "settled waits for the run");
  finish();
  await settled;
  assert.deepEqual(inboxed, [`app:${app.id}:MESSAGE_CREATE:${id}`]);
});

test("an app deleted on Discord while connected: its token check refuses it, the reconcile's lookup marks it deleted, offline", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA });
  const spare = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  await apps.connect(ANA, spare.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", app.id);
  const gateways = new AppGateways({ apps, directory, dispatch: () => {}, intervalMs: 60_000, retryMs: 0, checkMs: 0, goneCheckMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {} });
  after(() => gateways.stop());
  await gateways.reconcile();
  await until(() => gateways.connected.includes(app.id));
  const status = async (id: string) => (await apps.find(id))!.status;

  // Deleted in the portal: the token check's 401 makes it needs_token, then the lookup (Unknown Application) deleted.
  // A ready app with no bot, deleted too, is found the same way; one whose token was only reset stays needs_token.
  fakes.deleteApp(app);
  fakes.deleteApp(spare);
  for (let i = 0; i < 200 && ((await status(app.id)) !== "deleted" || (await status(spare.id)) !== "deleted"); i++) {
    await gateways.reconcile();
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.deepEqual([await status(app.id), await status(spare.id)], ["deleted", "deleted"]);
  await gateways.reconcile();
  assert.deepEqual(gateways.connected, []);
  // Its bot is still under it until its owner removes it.
  assert.equal((await directory.bot("mochi"))!.app, app.id);
});

test("an app's identifies are budgeted: one failing over and over goes offline long before Discord's 1000 a day, and none start near that limit", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", app.id);
  const gateways = new AppGateways({ apps, directory, dispatch: () => {}, intervalMs: 60_000, retryMs: 0, identifiesPerDay: 3, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {} });
  after(() => gateways.stop());
  const identifiedOn = () => gateway.connections.filter(conn => conn.received.some(p => p.op === 2 && p.d.token === app.token));

  // Each connection drops right after its IDENTIFY, before READY: every reconnect identifies afresh.
  gateway.answerIdentify = false;
  const dropping = setInterval(() => { for (const conn of identifiedOn()) if (conn.closeCode === undefined) conn.ws.close(4000); }, 5);
  try {
    await gateways.reconcile();
    for (let i = 0; i < 250 && (await apps.find(app.id))!.gateway?.state !== "offline"; i++) await new Promise(resolve => setTimeout(resolve, 20));
  } finally {
    clearInterval(dropping);
    gateway.answerIdentify = true;
  }
  assert.equal(identifiedOn().length, 3, "three identifies, then no more");
  const found = (await apps.find(app.id))!;
  assert.equal(found.status, "ready", "the token is fine: nothing to paste");
  assert.match(found.gateway!.detail!, /kept failing, so camel stopped reconnecting until/);
  // Its retry waits out the day: reconciling doesn't identify again.
  await gateways.reconcile();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(identifiedOn().length, 3);
  assert.deepEqual(gateways.connected, []);
  gateways.stop();

  // Discord says few identifies are left today (another process used them): it isn't connected until they reset.
  const handler = rest.handler;
  rest.handler = req => req.path === "/gateway/bot"
    ? { body: { url: gateway.url, shards: 1, session_start_limit: { total: 1000, remaining: 40, reset_after: 3_600_000, max_concurrency: 1 } } }
    : handler!(req);
  try {
    const fresh = new AppGateways({ apps, directory, dispatch: () => {}, intervalMs: 60_000, retryMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {} });
    after(() => fresh.stop());
    await fresh.reconcile();
    for (let i = 0; i < 100 && !/few more connections today \(40 of 1000\)/.test((await apps.find(app.id))!.gateway?.detail ?? ""); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.match((await apps.find(app.id))!.gateway!.detail!, /few more connections today \(40 of 1000\)/);
    assert.equal(identifiedOn().length, 3, "never identified");
    assert.deepEqual(fresh.connected, []);
  } finally {
    rest.handler = handler;
  }
});

test("each check keeps an app's commands and buttons reaching its bot: an emptied endpoint is set again, one elsewhere and refused commands are said", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  // Endpoint/command changes happen before the audit's final persistence. Keep that write slow so the
  // test catches attempts to start the next audit from an intermediate side effect.
  let completedAudits = 0;
  const persistProblem = apps.setCommandsProblem.bind(apps);
  apps.setCommandsProblem = async (...args) => {
    await new Promise(resolve => setTimeout(resolve, 50));
    await persistProblem(...args);
    completedAudits++;
  };
  const app = fakes.add({ owner: ANA });
  await apps.connect(ANA, app.token);
  const ours = apps.interactionsUrl(app.id);
  assert.equal(app.endpoint, ours);
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.setApp("mochi", app.id);
  await directory.setManifest("mochi", { commands: [{ name: "roll", description: "Roll a die" }] });
  const checking = (checkMs: number) => new AppGateways({ apps, directory, dispatch: () => {}, intervalMs: 60_000, retryMs: 0, checkMs, identifyIntervalMs: 0, reconnectBaseMs: 10, onError: () => {} });
  const problem = async () => (await apps.find(app.id))!.commandsProblem;

  const a = checking(0);
  after(() => a.stop());
  await a.reconcile();
  await gateway.until(() => gateway.connections.some(conn => conn.received.some(p => p.op === 2 && p.d.token === app.token)));
  const audit = async () => {
    const before = completedAudits;
    await a.reconcile();
    await until(() => completedAudits > before);
    // Let #audit return and its finally clear the in-flight guard before another scenario starts.
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  // The first check, right after connecting: commands registered elsewhere (or never) become the bot's released ones.
  await audit();
  assert.deepEqual(app.commands.map(c => c.name), ["roll"]);
  assert.equal(await problem(), null);
  const redirect = async () => (await pg!.db.query("select oauth_redirect from discord_apps where application_id = $1", [app.id])).rows[0].oauth_redirect;
  assert.equal(await redirect(), "none");

  // Server page failures belong to the worker, never the app's global registration problem.
  await pg!.db.query("insert into app_bots (bot, owner) values ('mochi', $1) on conflict do nothing", [ANA]);
  await directory.bind("mochi", GUILD, [CHANNEL]);
  await directory.bind("mochi", "100000000000000099", []);
  await directory.serverCommands.replace("mochi", GUILD, ANA, "commands", [{ name: "rules", description: "Page rules" }]);
  const baseHandler = rest.handler;
  let guildCalls = 0;
  try {
    for (const [status, code] of [[403, 50001], [404, 10004], [400, 50035]]) {
      rest.handler = req => {
        if (req.path.startsWith(`/applications/${app.id}/guilds/`)) { guildCalls++; return { status, body: { code, message: "Server commands refused" } }; }
        return baseHandler(req);
      };
      await pg!.db.query("delete from server_command_syncs where app_id = $1", [app.id]);
      await audit();
      assert.equal(await problem(), null);
      assert.deepEqual((await pg!.db.query("select guild_id from server_command_syncs where app_id = $1", [app.id])).rows, [{ guild_id: GUILD }]);
    }
    assert.equal(guildCalls, 0);
  } finally { rest.handler = baseHandler; }

  // A save of the portal's General Information page from a stale tab empties the endpoint: set again at the next check.
  app.endpoint = null;
  await audit();
  assert.equal(app.endpoint, ours);
  assert.equal(await problem(), null);

  // Pointed elsewhere by its owner: left alone, and said, with the portal page to fix it on.
  app.endpoint = "https://example.org/hooks/discord";
  app.redirects = ["https://bots.example.com/auth/install/callback"];
  await audit();
  assert.equal(await redirect(), "ours");
  assert.equal((await problem())?.kind, "endpoint");
  assert.match((await problem())!.detail, /Interactions Endpoint URL is https:\/\/example\.org\/hooks\/discord, not camel's/);
  assert.equal(app.endpoint, "https://example.org/hooks/discord");
  const health = appHealth((await apps.find(app.id))!);
  assert.equal(health.commandsFixUrl, `https://discord.com/developers/applications/${app.id}/information`);
  assert.match(health.commandsProblem!, /Empty that field/);

  // Emptied: camel's again, and the problem goes.
  app.endpoint = null;
  await audit();
  assert.equal(app.endpoint, ours);

  // Discord refuses the commands: said, and tried again at the next check.
  const handler = rest.handler;
  rest.handler = req => req.method === "PUT" && req.path === `/applications/${app.id}/commands`
    ? { status: 400, body: { code: 50035, message: "Invalid Form Body", errors: { 0: { name: { _errors: [{ message: "Command name is invalid" }] } } } } }
    : handler!(req);
  await directory.setManifest("mochi", { commands: [{ name: "roll", description: "Roll a die" }, { name: "flip", description: "Flip a coin" }] });
  await audit();
  assert.deepEqual([(await problem())?.kind, appHealth((await apps.find(app.id))!).commandsFixUrl], ["registration", undefined]);
  assert.match((await problem())!.detail, /Discord didn't take mochi's slash commands \(Discord refused them: Command name is invalid\)/);
  rest.handler = handler;
  await audit();
  assert.deepEqual(app.commands.map(c => c.name).sort(), ["flip", "roll"]);

  // Requires OAuth2 Code Grant on, and no client secret to make the grant with: its invite link can't add it; said.
  app.codeGrant = true;
  await audit();
  assert.equal((await problem())?.kind, "code_grant");
  assert.match((await problem())!.detail, /Requires OAuth2 Code Grant switched on.*Unknown Integration/);
  assert.equal(appHealth((await apps.find(app.id))!).commandsFixUrl, `https://discord.com/developers/applications/${app.id}/bot`);
  app.codeGrant = false;
  await audit();
  assert.equal(await problem(), null);
  a.stop();

  // An interaction over the gateway (the app has no endpoint, so Discord sends it there): answered privately, and the
  // endpoint set again at once, without waiting for the next check.
  const b = checking(3_600_000);
  after(() => b.stop());
  await b.reconcile();
  await gateway.until(() => gateway.connections.filter(conn => conn.received.some(p => p.op === 2 && p.d.token === app.token)).length === 2);
  const conn = gateway.connections.filter(conn => conn.received.some(p => p.op === 2 && p.d.token === app.token)).at(-1)!;
  app.endpoint = null;
  const id = snowflake();
  const beforeInteraction = completedAudits;
  gateway.dispatch(conn, gateway.sessionOf(conn)!, "INTERACTION_CREATE", { id, application_id: app.id, type: 2, token: "itok", guild_id: GUILD, channel_id: CHANNEL, member: { user: USER }, data: { name: "roll" } });
  await until(() => completedAudits > beforeInteraction && rest.find("POST", `/interactions/${id}/itok/callback`).length === 1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(app.endpoint, ours);
  const [callback] = rest.find("POST", `/interactions/${id}/itok/callback`);
  assert.deepEqual(callback!.body, { type: 4, data: { content: OVER_GATEWAY, flags: 64 } });
  assert.equal(callback!.headers.authorization, undefined, "no bot token on an interaction callback");
});
