// Members' presences (src/discord/presences.ts, app-gateways.ts, src/app/presence.ts, host.ts getPresence): kept from
// GUILD_CREATE and PRESENCE_UPDATE, read by op 8 where a server isn't known whole, gathered into `presence` events within
// a budget, asked of Discord only for a bot whose manifest has `presence` (and an app with the intent), refused on the
// shared app until SHARED_PRESENCE, and read from the node holding the connection.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { BotEvent, MemberPresence, PresenceEvent } from "../src/types.ts";
import {
  AppFlags, AppGateways, DiscordApps, DiscordBotHost, DiscordRest, HostError, Intents, LocalTokenVault, MemoryBotDirectory, OFFLINE, PgBotDirectory, PresenceBudget, PresenceFeed, Presences,
  SendLimiter, appIntents, routeAppPresence, routePresence, sharedIntents, withoutRefusedIntent, type PresenceChange,
} from "../src/discord/index.ts";
import { PresenceReader } from "../src/app/presence.ts";
import { FakeApps, FakeGateway, FakeRest, until } from "./discord/fakes.ts";
import { testDatabase } from "./discord/pg.ts";

const ANA = "300000000000000001";
const BO = "300000000000000002";
const CY = "300000000000000003";
const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const CHANNEL = "200000000000000001";

const online = (state?: string, status = "online") => ({ status, activities: state ? [{ type: 4, name: "Custom Status", state, emoji: { name: "🔥" } }] : [] });
const raw = (user: string, guild: string, presence: object) => ({ user: { id: user }, guild_id: guild, ...presence });
const custom = (text: string | null, status: MemberPresence["status"] = "online"): MemberPresence =>
  ({ status, customStatus: text, activities: text ? [{ type: "custom", name: "Custom Status", state: text, emoji: "🔥" }] : [] });

test("a server's GUILD_CREATE makes it known whole: a member not kept is offline; updates replace, offline drops", () => {
  const presences = new Presences();
  assert.equal(presences.get(GUILD, ANA), undefined, "nothing known before its GUILD_CREATE");
  presences.observe("GUILD_CREATE", { id: GUILD, presences: [raw(ANA, GUILD, online("discord.gg/camel")), raw(BO, GUILD, { status: "idle", activities: [{ type: 2, name: "Spotify", details: "Song", state: "Artist" }] })] });
  assert.deepEqual(presences.get(GUILD, ANA), custom("discord.gg/camel"));
  assert.deepEqual(presences.get(GUILD, BO), { status: "idle", customStatus: null, activities: [{ type: "listening", name: "Spotify", details: "Song", state: "Artist" }] });
  assert.equal(presences.get(GUILD, CY), OFFLINE, "not kept in a whole server: offline");
  assert.equal(presences.size, 2);

  // A custom status change and going offline are changes; an idle switch or a new song alone aren't.
  assert.deepEqual(presences.observe("PRESENCE_UPDATE", raw(ANA, GUILD, online("vanity"))), { guild: GUILD, user: ANA, before: custom("discord.gg/camel"), after: custom("vanity") });
  assert.equal(presences.observe("PRESENCE_UPDATE", raw(ANA, GUILD, online("vanity", "idle"))), null);
  assert.equal(presences.get(GUILD, ANA)!.status, "idle", "kept all the same");
  assert.equal(presences.observe("PRESENCE_UPDATE", raw(BO, GUILD, { status: "idle", activities: [{ type: 2, name: "Spotify", details: "Other" }] })), null);
  assert.deepEqual(presences.observe("PRESENCE_UPDATE", raw(BO, GUILD, { status: "offline" }))?.after, OFFLINE);
  assert.equal(presences.size, 1, "an offline member in a whole server isn't kept");
  assert.equal(presences.observe("PRESENCE_UPDATE", raw(CY, GUILD, online())) !== null, true, "coming online is a change");

  // Texts are cut, activities capped; a server that leaves is forgotten.
  presences.observe("PRESENCE_UPDATE", raw(CY, GUILD, { status: "dnd", activities: Array.from({ length: 9 }, (_, i) => ({ type: 0, name: `${"x".repeat(300)}${i}` })) }));
  assert.equal(presences.get(GUILD, CY)!.activities.length, 5);
  assert.equal(presences.get(GUILD, CY)!.activities[0]!.name.length, 128);
  presences.observe("GUILD_DELETE", { id: GUILD });
  assert.equal(presences.get(GUILD, ANA), undefined);
  assert.equal(presences.size, 0);
});

test("a server not known whole: an update before is a quiet start, a read asks Discord once (op 8), its answer is kept", async () => {
  const presences = new Presences({ timeoutMs: 200 });
  // A resumed session: no GUILD_CREATE. Its first update says nothing about before.
  assert.equal(presences.observe("PRESENCE_UPDATE", raw(ANA, GUILD, online("hi"))), null);
  assert.deepEqual(presences.get(GUILD, ANA), custom("hi"), "kept from then on");
  assert.equal(presences.get(GUILD, BO), undefined, "anyone else isn't known");
  const sent: Array<{ op: number; d: any }> = [];
  const send = (op: number, d: any) => (sent.push({ op, d }), true);

  const read = presences.read(GUILD, BO, send);
  assert.deepEqual(sent.map(s => ({ ...s.d, nonce: undefined })), [{ guild_id: GUILD, user_ids: [BO], presences: true, limit: 0, nonce: undefined }]);
  assert.equal(sent[0]!.op, 8);
  presences.observe("GUILD_MEMBERS_CHUNK", { guild_id: GUILD, nonce: sent[0]!.d.nonce, members: [{ user: { id: BO } }], presences: [raw(BO, GUILD, online("gm"))] });
  assert.deepEqual(await read, custom("gm"));
  assert.deepEqual(await presences.read(GUILD, BO, send), custom("gm"), "kept: not asked again");
  assert.equal(sent.length, 1);
  // Found without a presence (Discord leaves offline ones out): offline, and kept; then an update is a change.
  const quiet = presences.read(GUILD, CY, send);
  presences.observe("GUILD_MEMBERS_CHUNK", { guild_id: GUILD, nonce: sent[1]!.d.nonce, members: [{ user: { id: CY } }] });
  assert.equal(await quiet, OFFLINE);
  assert.equal(presences.observe("PRESENCE_UPDATE", raw(CY, GUILD, online()))?.before, OFFLINE);

  // Discord limits op 8, or doesn't answer, or the shard is down: said, not hung.
  const limited = presences.read(OTHER_GUILD, ANA, send);
  presences.observe("RATE_LIMITED", { opcode: 8, retry_after: 12.3, meta: { guild_id: OTHER_GUILD, nonce: sent[2]!.d.nonce } });
  await assert.rejects(limited, (error: Error) => error instanceof HostError && /try again in 13 s/.test(error.message));
  await assert.rejects(presences.read(OTHER_GUILD, ANA, send), /in time/);
  await assert.rejects(presences.read(OTHER_GUILD, ANA, () => false), /reconnecting/);
  // A new session forgets its servers until their GUILD_CREATE.
  presences.observe("READY", { guilds: [{ id: GUILD, unavailable: true }] });
  assert.equal(presences.get(GUILD, ANA), undefined);
});

test("at most `max` members are kept: a server that doesn't fit isn't whole, and one that fills up stops being whole", () => {
  const presences = new Presences({ max: 2 });
  presences.observe("GUILD_CREATE", { id: OTHER_GUILD, presences: [raw(ANA, OTHER_GUILD, online()), raw(BO, OTHER_GUILD, online()), raw(CY, OTHER_GUILD, online())] });
  assert.equal(presences.get(OTHER_GUILD, ANA), undefined, "too big: reads ask Discord");
  assert.equal(presences.size, 0);
  presences.observe("GUILD_CREATE", { id: GUILD, presences: [raw(ANA, GUILD, online())] });
  presences.observe("PRESENCE_UPDATE", raw(BO, GUILD, online()));
  assert.equal(presences.size, 2);
  presences.observe("PRESENCE_UPDATE", raw(CY, GUILD, online()));
  assert.equal(presences.size, 2, "dropped");
  assert.equal(presences.get(GUILD, CY), undefined, "not offline: unknown, so a read asks Discord");
  // Watching only some servers (the shared app's): the rest is dropped as it comes, and pruned when unwatched.
  let watched = new Set([GUILD]);
  const some = new Presences({ watch: guild => watched.has(guild) });
  some.observe("GUILD_CREATE", { id: OTHER_GUILD, presences: [raw(ANA, OTHER_GUILD, online())] });
  some.observe("PRESENCE_UPDATE", raw(BO, OTHER_GUILD, online()));
  some.observe("GUILD_CREATE", { id: GUILD, presences: [raw(ANA, GUILD, online())] });
  assert.deepEqual([some.size, some.get(OTHER_GUILD, ANA), some.get(GUILD, ANA)?.status], [1, undefined, "online"]);
  watched = new Set();
  some.prune();
  assert.equal(some.size, 0);
});

test("a member's changes within the delay are one event, none when they went back; a bot's events a minute are capped", async () => {
  const presences = new Presences();
  presences.observe("GUILD_CREATE", { id: GUILD, presences: [raw(ANA, GUILD, online("a")), raw(BO, GUILD, online("x"))] });
  const delivered: Array<{ change: PresenceChange; key: string }> = [];
  const feed = new PresenceFeed({ delayMs: 40, deliver: async (change, key) => { delivered.push({ change, key }); } });
  after(() => feed.stop());
  const update = (user: string, state: string) => {
    const change = presences.observe("PRESENCE_UPDATE", raw(user, GUILD, online(state)));
    if (change) feed.push("app1", change, presences);
  };
  update(ANA, "b");
  update(ANA, "c");
  update(BO, "y");
  update(BO, "x");
  await until(() => delivered.length >= 1);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(delivered.length, 1, "Bo went back to what it was: nothing");
  assert.deepEqual([delivered[0]!.change.before.customStatus, delivered[0]!.change.after.customStatus], ["a", "c"]);
  assert.match(delivered[0]!.key, new RegExp(`^app1:PRESENCE:${GUILD}:${ANA}:\\d+$`));

  const budget = new PresenceBudget(2);
  assert.deepEqual([budget.take("b1", 0), budget.take("b1", 1), budget.take("b1", 2), budget.take("b2", 2)], [true, true, false, true]);
  assert.equal(budget.take("b1", 60_001), true, "a minute later");
});

test("presence events reach the bots there with `presence` and a handler (when known), never for the app's own user", async () => {
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "watcher", name: "watcher" });
  await directory.upsertBot({ id: "quiet", name: "quiet" });
  await directory.upsertBot({ id: "deaf", name: "deaf" });
  for (const bot of ["watcher", "quiet", "deaf"]) await directory.bind(bot, GUILD, [CHANNEL]);
  await directory.setManifest("watcher", { presence: true });
  await directory.setManifest("deaf", { members: true });
  await directory.setManifest("quiet", { presence: true });
  const change: PresenceChange = { guild: GUILD, user: ANA, before: custom(null), after: custom("discord.gg/camel") };
  const budget = new PresenceBudget();
  const events = await routePresence(directory, "999", change, budget);
  assert.deepEqual(events.map(e => e.bot).sort(), ["quiet", "watcher"]);
  assert.deepEqual({ ...events[0]!, bot: "", at: 0 }, { kind: "presence", bot: "", guild: GUILD, channel: null, user: { id: ANA, name: "" }, at: 0, presence: change.after, before: change.before } satisfies PresenceEvent);
  assert.deepEqual(await routePresence(directory, ANA, change, budget), [], "the app's own");

  await directory.upsertBot({ id: "own", name: "own" });
  await directory.setApp("own", "700000000000000001");
  await directory.setManifest("own", { presence: true });
  const own = { ...(await directory.bot("own"))!, handlers: ["message" as const] };
  assert.deepEqual(await routeAppPresence(directory, own, "999", change, budget), [], "not added to that server");
  await directory.bind("own", GUILD, [CHANNEL]);
  assert.deepEqual(await routeAppPresence(directory, own, "999", change, budget), [], "no presence handler in its version");
  assert.equal((await routeAppPresence(directory, { ...own, handlers: ["presence"] }, "999", change, budget)).length, 1);
});

test("Presence is asked of Discord only for a bot with `presence` on an app that has it; dropped first after a 4014", () => {
  const content = AppFlags.GATEWAY_MESSAGE_CONTENT;
  assert.equal(appIntents(content | AppFlags.GATEWAY_PRESENCE_LIMITED) & Intents.GUILD_PRESENCES, 0, "no bot asks");
  assert.equal(appIntents(content, true) & Intents.GUILD_PRESENCES, 0, "the app hasn't it");
  assert.equal(appIntents(content | AppFlags.GATEWAY_PRESENCE_LIMITED, true) & Intents.GUILD_PRESENCES, Intents.GUILD_PRESENCES);
  assert.equal(appIntents(content | AppFlags.GATEWAY_PRESENCE, true) & Intents.GUILD_PRESENCES, Intents.GUILD_PRESENCES, "granted by Discord's review");
  assert.equal(sharedIntents(content | AppFlags.GATEWAY_PRESENCE) & Intents.GUILD_PRESENCES, 0, "the shared app: off unless SHARED_PRESENCE");
  assert.equal(sharedIntents(content | AppFlags.GATEWAY_PRESENCE, true) & Intents.GUILD_PRESENCES, Intents.GUILD_PRESENCES);
  assert.equal(sharedIntents(null, true) & Intents.GUILD_PRESENCES, 0, "unread flags never ask for it");
  const all = appIntents(content | AppFlags.GATEWAY_GUILD_MEMBERS | AppFlags.GATEWAY_PRESENCE, true);
  assert.equal(withoutRefusedIntent(all), all & ~Intents.GUILD_PRESENCES);
  assert.equal(withoutRefusedIntent(withoutRefusedIntent(all)), all & ~Intents.GUILD_PRESENCES & ~Intents.GUILD_MEMBERS);
});

test("getPresence: needs `presence`, a server of the bot's, and an own app (or SHARED_PRESENCE); reads from the reader", async () => {
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "watcher", name: "watcher" });
  await directory.bind("watcher", GUILD, [CHANNEL]);
  const asked: string[][] = [];
  const presence = async (app: string, guild: string, user: string) => (asked.push([app, guild, user]), custom("hi"));
  const event: BotEvent = { kind: "message", bot: "watcher", guild: GUILD, channel: CHANNEL, user: { id: ANA, name: "ana" }, at: 0, message: { id: "1", content: "", mentionsBot: false } };
  const host = (options: { presence?: boolean; ownApp?: boolean; sharedPresence?: boolean }) => new DiscordBotHost({
    rest: new DiscordRest({ token: "t", baseUrl: "http://127.0.0.1:9" }), applicationId: "500000000000000001", directory, limiter: new SendLimiter(), event,
    capabilities: { presence: options.presence !== false }, presence, ...(options.ownApp ? { ownApp: true } : {}), ...(options.sharedPresence ? { sharedPresence: true } : {}),
  });
  await assert.rejects(host({ presence: false, ownApp: true }).getPresence(BO, null), /needs `presence: true`/);
  await assert.rejects(host({}).getPresence(BO, null), /own Discord app for now/);
  await assert.rejects(host({ ownApp: true }).getPresence(BO, OTHER_GUILD), /reads only servers the bot is added to/);
  await assert.rejects(host({ ownApp: true }).getPresence("nope", null), HostError);
  assert.deepEqual(await host({ ownApp: true }).getPresence(BO, null), custom("hi"));
  assert.deepEqual(await host({ sharedPresence: true }).getPresence(BO, GUILD), custom("hi"));
  assert.deepEqual(asked, [["500000000000000001", GUILD, BO], ["500000000000000001", GUILD, BO]]);
});

test("the reader asks this node first, then the live nodes that may hold the connection; HostErrors travel back", async () => {
  const forwarded: Array<{ url: string; body: any }> = [];
  const db = { query: async () => ({ rows: [
    { node: "gw-1", url: "http://gw-1", gateway: { shards: [0], total: 1, apps: false } },
    { node: "gw-2", url: "http://gw-2", gateway: { shards: [], total: 0, apps: true } },
    { node: "gw-3", url: "http://gw-3", gateway: { shards: [], total: 0, apps: true } },
  ] }) } as any;
  let here: Promise<MemberPresence> | null = null;
  const answers: Record<string, unknown> = { "http://gw-2": { notHere: true }, "http://gw-3": { ok: true, presence: custom("far") } };
  const reader = new PresenceReader({
    db, node: "me", internalSecret: "s", sharedAppId: "500000000000000001", local: () => here,
    fetch: (async (url: URL, init: RequestInit) => {
      forwarded.push({ url: url.origin, body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify(answers[url.origin]), { status: 200 });
    }) as typeof fetch,
  });
  const APP = "700000000000000001";
  assert.deepEqual(await reader.read(APP, GUILD, ANA), custom("far"));
  assert.deepEqual(forwarded.map(f => f.url), ["http://gw-2", "http://gw-3"], "own apps' nodes only, in turn");
  assert.deepEqual(forwarded[0]!.body, { app: APP, guild: GUILD, user: ANA });
  answers["http://gw-3"] = { ok: false, error: "switch on Bot > Presence Intent" };
  await assert.rejects(reader.read(APP, GUILD, ANA), (error: Error) => error instanceof HostError && /Presence Intent/.test(error.message));
  answers["http://gw-3"] = { notHere: true };
  await assert.rejects(reader.read(APP, GUILD, ANA), /reconnecting/);
  here = Promise.resolve(custom("near"));
  forwarded.length = 0;
  assert.deepEqual(await reader.read(APP, GUILD, ANA), custom("near"));
  assert.equal(forwarded.length, 0);
  assert.deepEqual(await reader.handle({ app: "x", guild: GUILD, user: ANA }), { ok: false, error: "a presence read takes an app, a server and a user" });
});

// An own app's connection, against Discord faked at its gateway and REST boundaries.

const pg = await testDatabase();
const skip = pg ? false : "TEST_DATABASE_URL is not set";
const rest = await new FakeRest().start();
const gateway = await new FakeGateway().start();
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
  await pg.db.query("insert into users (id, name) values ($1, 'Ana') on conflict do nothing", [ANA]);
});

test("an own app whose bot asks for presences: identified with them, keeps them, reads them, sends its bot events; a 4014 drops them", { skip, timeout: 60_000 }, async () => {
  const directory = new PgBotDirectory(pg!.db);
  const apps = new DiscordApps({ db: pg!.db, vault: new LocalTokenVault(randomBytes(32)), publicUrl: "https://bots.example.com", sharedApplicationId: "500000000000000001", apiBase: rest.url });
  const app = fakes.add({ owner: ANA, flags: AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED | AppFlags.GATEWAY_PRESENCE_LIMITED });
  const plain = fakes.add({ owner: ANA, flags: AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED | AppFlags.GATEWAY_PRESENCE_LIMITED });
  for (const a of [app, plain]) await apps.connect(ANA, a.token);
  await directory.upsertBot({ id: "watcher", name: "watcher" });
  await directory.upsertBot({ id: "plain", name: "plain" });
  await directory.setApp("watcher", app.id);
  await directory.setApp("plain", plain.id);
  await directory.bind("watcher", GUILD, [CHANNEL]);
  await directory.setManifest("watcher", { presence: true });
  await directory.setManifest("plain", { members: true });

  const events: BotEvent[] = [];
  const gateways = new AppGateways({ apps, directory, dispatch: event => { events.push(event); }, intervalMs: 60_000, retryMs: 0, identifyIntervalMs: 0, reconnectBaseMs: 10, presences: { delayMs: 30, timeoutMs: 2_000 }, onError: () => {} });
  after(() => gateways.stop());
  const identified = (token: string) => gateway.connections.flatMap(c => c.received.filter(p => p.op === 2 && p.d.token === token).map(p => ({ conn: c, d: p.d })));
  await gateways.reconcile();
  await gateway.until(() => identified(app.token).length === 1 && identified(plain.token).length === 1);
  assert.equal(identified(app.token)[0]!.d.intents & Intents.GUILD_PRESENCES, Intents.GUILD_PRESENCES);
  assert.equal(identified(plain.token)[0]!.d.intents & Intents.GUILD_PRESENCES, 0, "its bot doesn't ask: never sent them");
  // Live once READY is in.
  const live = async (id: string) => {
    for (let i = 0; i < 100; i++) {
      const read = gateways.presence(id, GUILD, ANA);
      if (read) return void read.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  await live(plain.id);
  await assert.rejects(gateways.presence(plain.id, GUILD, ANA)!, /doesn't ask for presences/);
  assert.equal(gateways.presence("700000000000000999", GUILD, ANA), null, "not held here");

  const conn = identified(app.token)[0]!.conn;
  const send = (type: string, data: unknown) => gateway.dispatch(conn, gateway.sessionOf(conn)!, type, data);
  await live(app.id);
  send("GUILD_CREATE", { id: GUILD, name: "Camels", presences: [raw(ANA, GUILD, online("hi"))] });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(await gateways.presence(app.id, GUILD, ANA), custom("hi"));
  assert.equal(await gateways.presence(app.id, GUILD, BO), OFFLINE);

  // A server not known whole: asked of Discord on the app's connection (op 8).
  const reading = gateways.presence(app.id, OTHER_GUILD, BO)!;
  await gateway.until(() => conn.received.some(p => p.op === 8 && p.d.guild_id === OTHER_GUILD));
  const asked = conn.received.find(p => p.op === 8 && p.d.guild_id === OTHER_GUILD)!.d;
  assert.deepEqual({ ...asked, nonce: undefined }, { guild_id: OTHER_GUILD, user_ids: [BO], presences: true, limit: 0, nonce: undefined });
  send("GUILD_MEMBERS_CHUNK", { guild_id: OTHER_GUILD, nonce: asked.nonce, members: [{ user: { id: BO } }], presences: [raw(BO, OTHER_GUILD, online("gm"))] });
  assert.deepEqual(await reading, custom("gm"));

  // Ana sets a vanity status, then goes idle: one event, about the status.
  send("PRESENCE_UPDATE", raw(ANA, GUILD, online("discord.gg/camel")));
  send("PRESENCE_UPDATE", raw(ANA, GUILD, online("discord.gg/camel", "idle")));
  await until(() => events.length === 1);
  const [event] = events as PresenceEvent[];
  assert.deepEqual([event!.kind, event!.bot, event!.guild, event!.user.id, event!.before.customStatus, event!.presence.customStatus, event!.presence.status],
    ["presence", "watcher", GUILD, ANA, "hi", "discord.gg/camel", "idle"]);
  send("PRESENCE_UPDATE", raw(ANA, GUILD, online("discord.gg/camel", "dnd")));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(events.length, 1, "a status switch alone isn't an event");

  // Discord refuses an intent (4014) while it asked for Presence: recorded without it, Message Content kept.
  app.flags = AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED;
  conn.ws.close(4014);
  for (let i = 0; i < 100 && (await apps.find(app.id))!.flags !== AppFlags.GATEWAY_MESSAGE_CONTENT_LIMITED; i++) await new Promise(resolve => setTimeout(resolve, 20));
  await gateways.reconcile();
  await gateway.until(() => identified(app.token).length === 2);
  assert.equal(identified(app.token)[1]!.d.intents & Intents.GUILD_PRESENCES, 0);
  assert.equal(identified(app.token)[1]!.d.intents & Intents.MESSAGE_CONTENT, Intents.MESSAGE_CONTENT);
  await live(app.id);
  await assert.rejects(gateways.presence(app.id, GUILD, ANA)!, /switch on Bot > Presence Intent/);
});
