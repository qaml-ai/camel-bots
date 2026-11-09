import { after, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { Bots } from "../src/api/bots.ts";
import { PublicLinks } from "../src/api/public-links.ts";
import { FirstUsers } from "../src/api/first-users.ts";
import { VoiceCalls } from "../src/app/voice.ts";
import { DiscordBotHost, SendLimiter } from "../src/discord/host.ts";
import { Permissions } from "../src/discord/api.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { BOT_PERMISSIONS, MODERATION_PERMISSIONS, botPermissions } from "../src/discord/install.ts";
import { invalidatePublicServers, publicServers, requirePublicCapability } from "../src/discord/public-consent.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const OWNER = "300000000000000001", APP = "500000000000000001", GUILD = "100000000000000001", CHANNEL = "200000000000000001";
const origin = "https://bots.example";
async function fixture() {
  const { pool } = await testDatabase(), db = pool();
  await db.query("insert into users (id, name) values ($1, 'Ana')", [OWNER]);
  await db.query("insert into discord_bots (bot, name, manifest) values ('mochi', 'mochi', '{\"storage\":\"server\"}')");
  await db.query("insert into app_bots (bot, owner) values ('mochi', $1)", [OWNER]);
  await db.query("insert into bot_versions (bot, version, script, manifest) values ('mochi', 1, '', '{\"storage\":\"server\"}')");
  await db.query("insert into bot_releases (bot, version) values ('mochi', 1)");
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Cool Server', true)", [GUILD]);
  await new PgBotDirectory(db).bind("mochi", GUILD, [CHANNEL]);
  return { db, pool };
}

test("a second node's empty consent snapshot cannot authorize a new other server", async () => {
  const { db, pool } = await fixture(), second = pool();
  const before = await publicServers(second, "mochi", origin);
  assert.equal(before.servers.size, 0);
  await db.query("insert into bot_public_servers (bot, guild, permissions) values ('mochi', $1, 0)", [GUILD]);
  invalidatePublicServers(db, "mochi");
  await assert.rejects(async () => requirePublicCapability(before, GUILD, "moderation"), /hasn't allowed/);
  await assert.rejects(async () => requirePublicCapability(await publicServers(second, "mochi", origin), GUILD, "roles"), /hasn't allowed/);
  await requirePublicCapability(await publicServers(second, "mochi", origin), "owner-server", "roles");
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', 'owner-server')");
  await assert.rejects(async () => requirePublicCapability(await publicServers(second, "mochi", origin), "owner-server", "roles"), /hasn't allowed/);
});

test("role mentions in other servers need Mention Everyone unless the role is mentionable", async () => {
  const { db } = await fixture(), fake = await new FakeRest().start();
  after(() => fake.stop());
  const OPEN = "400000000000000001", CLOSED = "400000000000000002";
  fake.handler = req => {
    if (req.path === `/guilds/${GUILD}/roles`) return { body: [{ id: OPEN, mentionable: true }, { id: CLOSED, mentionable: false }] };
    if (req.path === `/channels/${CHANNEL}`) return { body: { id: CHANNEL, guild_id: GUILD, type: 0 } };
    return undefined;
  };
  await db.query("insert into bot_public_servers (bot, guild, capabilities) values ('mochi', $1, '{mentionRoles}')", [GUILD]);
  const consent = await publicServers(db, "mochi", origin);
  const make = () => new DiscordBotHost({ directory: new PgBotDirectory(db), rest: new DiscordRest({ token: "test", baseUrl: fake.url }),
    applicationId: APP, limiter: new SendLimiter({ limit: 1000 }), capabilities: { mentionRoles: true }, publicConsent: consent,
    event: { kind: "message", bot: "mochi", guild: GUILD, channel: CHANNEL, at: Date.now(), user: { id: OWNER, name: "Ana" }, message: { id: snowflake(), content: "hi", mentionsBot: true } } });
  await make().send(CHANNEL, `<@&${OPEN}> <@&${CLOSED}>`);
  const sent = () => fake.find("POST", `/channels/${CHANNEL}/messages`).at(-1)!.body.allowed_mentions;
  assert.ok(!sent().parse.includes("roles")); assert.deepEqual(sent().roles, [OPEN]);
  consent.servers.set(GUILD, Permissions.MENTION_EVERYONE);
  await make().send(CHANNEL, `<@&${CLOSED}>`);
  assert.ok(sent().parse.includes("roles"));
  consent.capabilities!.get(GUILD)!.delete("mentionRoles");
  await make().send(CHANNEL, `<@&${CLOSED}>`);
  assert.ok(!sent().parse.includes("roles"));
});

test("VoiceCalls.join checks Connect and Speak before any gateway or realtime work", async () => {
  const { db } = await fixture(), fake = await new FakeRest().start();
  after(() => fake.stop());
  fake.handler = req => req.path === `/channels/${CHANNEL}` ? { body: { id: CHANNEL, guild_id: GUILD, type: 2 } } : undefined;
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
  const voice = new VoiceCalls({ db, directory: new PgBotDirectory(db), node: "test", sharedAppId: APP, internalSecret: "test",
    accept: async () => true, webhookSecret: "test", camelRun: { url: "http://127.0.0.1:1", apiKey: "test" }, restOf: async () => new DiscordRest({ token: "test", baseUrl: fake.url }) });
  await assert.rejects(voice.join("mochi", CHANNEL), /hasn't allowed mochi to listen/);
  await db.query("update bot_public_servers set capabilities = '{listen}', permissions = $1", [String(Permissions.CONNECT)]);
  invalidatePublicServers(db, "mochi");
  await assert.rejects(voice.join("mochi", CHANNEL, { speak: true }), /hasn't allowed mochi to speak/);
  await db.query("update bot_public_servers set capabilities = '{listen,speak}'");
  await assert.rejects(voice.join("mochi", CHANNEL, { records: true }), /hasn't allowed mochi to record voice/);
  assert.equal((await db.query("select reason from voice_auto_join_holds where bot = 'mochi'")).rows[0].reason, "consent");
  assert.equal((await db.query("select count(*)::int as n from voice_calls")).rows[0].n, 0);
});

test("unpicked owner installs and hello drafts exclude other servers", async () => {
  const { db } = await fixture();
  await db.query("insert into discord_bots (bot, name, manifest) values ('guard', 'guard', '{\"moderation\":true}')");
  await db.query("insert into bot_versions (bot, version, script, manifest) values ('guard', 1, '', '{\"moderation\":true}')");
  await new PgBotDirectory(db).bind("guard", GUILD, [CHANNEL]);
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
  const bots = new Bots({ db, admin: { directory: new PgBotDirectory(db) } } as ConstructorParameters<typeof Bots>[0]);
  assert.equal(await bots.unpickedPermissions(OWNER, "mochi"), botPermissions({}, { sharedApp: true }));
  const hellos = new FirstUsers({ db, publicUrl: origin, applicationId: APP, rest: {} as DiscordRest, post: async () => { throw new Error("unused"); } });
  await assert.rejects(hellos.draft(OWNER, "mochi"), /isn't in a server yet/);
  await db.query("delete from bot_public_servers");
  assert.equal((await bots.unpickedPermissions(OWNER, "mochi")) & MODERATION_PERMISSIONS, MODERATION_PERMISSIONS);
});

test("link operations and bind work with one pool connection; Discord sync runs after commit", async () => {
  const { db: fixtureDb } = await fixture();
  const db = new pg.Pool({ connectionString: fixtureDb.options.connectionString, max: 1, connectionTimeoutMillis: 500 });
  after(() => db.end());
  const bots = { bind: async (_bot: string, _guild: string, _channel: string, options: { save?: () => Promise<void> }) => {
    await options.save!();
    await db.query("select 1");
    return { name: "mochi", bindings: [] };
  }, syncServer: async () => {
    assert.equal((await db.query("select count(*)::int as n from discord_bindings")).rows[0].n, 0);
  } } as unknown as Bots;
  const links = new PublicLinks({ db, bots, publicUrl: origin });
  const on = await links.turnOn("mochi", OWNER), code = new URL(on.url!).pathname.split("/").at(-1)!;
  await new PgBotDirectory(db).unbind("mochi", GUILD);
  const expires = Date.now() + 60_000;
  await links.installed(code, GUILD, { id: OWNER, name: "Ana" }, expires);
  await links.bind(code, GUILD, CHANNEL, false, { expires, permissions: BOT_PERMISSIONS });
  assert.equal((await links.view("mochi")).servers, 1);
  await links.turnOff("mochi", OWNER, true);
  assert.equal((await links.view("mochi")).servers, 0);
});

test("round 2: permission aliases and bitless capabilities never expand consent", async t => {
  const { db } = await fixture();
  await db.query("insert into bot_public_servers (bot, guild, permissions) values ('mochi', $1, $2)", [GUILD, String(botPermissions({ roles: true, channels: true, moveMembers: true, listen: true }))]);
  const consent = await publicServers(db, "mochi", origin);
  for (const capability of ["manageRoles", "manageChannels", "listen", "recordVoice", "history", "members", "presence"]) {
    await t.test(capability, async () => assert.rejects(requirePublicCapability(consent, GUILD, capability), /hasn't allowed/, capability));
  }
});

test("round 2: public asks are capability phrases", async () => {
  const { db } = await fixture();
  await db.query(`update bot_versions set manifest = '{"storage":"server","history":true,"members":true,"recordVoice":true,"moderation":true}'`);
  const links = new PublicLinks({ db, bots: {} as Bots, publicUrl: origin });
  const on = await links.turnOn("mochi", OWNER), code = new URL(on.url!).pathname.split("/").at(-1)!;
  assert.deepEqual(new Set((await links.publicBot(code)).bot.asks), new Set(["Read message history", "See the member list", "Record voice", "Ban, kick and time out members"]));
});

test("round 2: installer ids stay private", async () => {
  const { db } = await fixture();
  const links = new PublicLinks({ db, bots: {} as Bots, publicUrl: origin });
  await db.query("insert into bot_public_servers (bot, guild, added_by, added_by_name) values ('mochi', $1, $2, 'Ana')", [GUILD, OWNER]);
  assert.deepEqual((await links.servers("mochi")).servers[0].addedBy, { name: "Ana" });
});

const ELSEWHERE = "100000000000000002", ELSE_CHANNEL = "200000000000000002", PERSON = "300000000000000002", ROLE = "400000000000000001";
async function hostFixture(guild = GUILD, maxActionsPerEvent = 200) {
  const { MemoryBotDirectory } = await import("../src/discord/directory.ts");
  const directory = new MemoryBotDirectory(), fake = await new FakeRest().start();
  after(() => fake.stop());
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await directory.bind("mochi", GUILD, [CHANNEL]); await directory.bind("mochi", ELSEWHERE, [ELSE_CHANNEL]);
  const all = { roles: true, channels: true, manageChannels: true, manageRoles: true, messages: true, moderation: true, history: true, members: true, presence: true, pins: true, audit: true };
  const consent = { name: "mochi", url: null, servers: new Map([[ELSEWHERE, botPermissions(all)]]), capabilities: new Map([[ELSEWHERE, new Set(Object.keys(all))]]) };
  fake.handler = req => {
    if (req.path === "/users/@me") return { body: { id: APP } };
    if (/^\/channels\/\d+$/.test(req.path)) return { body: { id: req.path.split("/").at(-1), guild_id: req.path.includes(ELSE_CHANNEL) ? ELSEWHERE : GUILD, type: 0, permission_overwrites: [] } };
    if (/\/roles\//.test(req.path)) return { body: { id: ROLE, permissions: String(Permissions.ADMINISTRATOR) } };
    if (/\/members\//.test(req.path)) return { body: { user: { id: PERSON }, roles: [] } };
    if (/\/guilds\/\d+$/.test(req.path)) return { body: { id: guild, name: "Server", owner_id: PERSON } };
    if (req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE") return { status: 204 };
    if (req.method === "GET") return { body: [] };
    return undefined;
  };
  const make = (server = guild) => new DiscordBotHost({ directory, rest: new DiscordRest({ token: "test", baseUrl: fake.url, maxRetries: 0 }), applicationId: APP,
    limiter: new SendLimiter({ limit: 10000 }), capabilities: all, publicConsent: consent, maxActionsPerEvent,
    event: { kind: "message", bot: "mochi", guild: server, channel: server === GUILD ? CHANNEL : ELSE_CHANNEL, at: Date.now(), user: { id: OWNER, name: "Ana" }, message: { id: snowflake(), content: "hi", mentionsBot: true } } });
  return { directory, fake, make, consent, all };
}

test("round 2: other-server reads and writes require an event in that server", async () => {
  const { make } = await hostFixture();
  for (const call of [() => make().send(ELSE_CHANNEL, "hi"), () => make().fetchMessages(ELSE_CHANNEL, {}), () => make().listMembers(ELSEWHERE, {}),
    () => make().fetchMember(ELSEWHERE, PERSON), () => make().getServer(ELSEWHERE), () => make().listChannels(ELSEWHERE), () => make().getRole(ELSEWHERE, ROLE),
    () => make().listEmojis(ELSEWHERE), () => make().listStickers(ELSEWHERE), () => make().listScheduledEvents(ELSEWHERE), () => make().listPins(ELSE_CHANNEL, {}),
    () => make().leaveServer(ELSEWHERE), () => make().ban(ELSEWHERE, PERSON, {})]) await assert.rejects(call, /event in that same server/);
  await make().getServer(GUILD);
});

test("round 2: roles cannot grant permissions outside the server agreement", async () => {
  const { make } = await hostFixture(ELSEWHERE);
  await assert.rejects(make().createRole({ guild: ELSEWHERE, name: "admin", permissions: ["mentionEveryone"] }), /more permissions than this server allowed/);
  await assert.rejects(make().editRole(ROLE, { permissions: ["mentionEveryone"] }), /more permissions than this server allowed/);
  await assert.rejects(make().addRole(ELSEWHERE, PERSON, ROLE, {}), /more permissions than this server allowed/);
});

test("round 2: DMs validate the explicit guild and never find strangers through other servers", async () => {
  const { make, fake } = await hostFixture(ELSEWHERE);
  await assert.rejects(make().dm(PERSON, "hi", { guild: "100000000000000009" }), /reads only servers/);
  // The member exists only in the other server; an owner's-server search must not use it.
  const handler = fake.handler;
  fake.handler = req => req.path === `/guilds/${GUILD}/members/${PERSON}` ? { status: 404, body: { code: 10007 } } : handler!(req);
  await assert.rejects(make().dm(PERSON, "hi"), /only the person|isn't a member/);
  await assert.rejects(make(GUILD).dm(PERSON, "hi"), /isn't a member/);
});

test("round 2: DMs check the actual shared server, including the owner-DM exception", async () => {
  const { make, fake, consent, all } = await hostFixture(ELSEWHERE);
  consent.capabilities.get(ELSEWHERE)!.delete("messages");
  await assert.rejects(make().dm(OWNER, "hi", { guild: GUILD }), /hasn't allowed mochi/);
  all.messages = false;
  const handler = fake.handler;
  fake.handler = req => req.path === `/guilds/${GUILD}` ? { body: { id: GUILD, owner_id: OWNER } } : handler!(req);
  await assert.rejects(make().dm(OWNER, "hi", { guild: GUILD }), /messages/);
});

test("round 2: auto binding in other servers grants commands, not arbitrary channel access", async () => {
  const { ALL_CHANNELS } = await import("../src/discord/directory.ts");
  const { make, directory } = await hostFixture(ELSEWHERE);
  await directory.bind("mochi", ELSEWHERE, ALL_CHANNELS, { auto: true });
  await assert.rejects(make().fetchMessages(ELSE_CHANNEL, {}), /isn't added|not added|add it/i);
  await assert.rejects(make(GUILD).send(ELSE_CHANNEL, "hi"), /event in that same server/);
});

test("round 2: failed channel lookups spend the action cap and remember 404s per bot", async () => {
  const { make, fake } = await hostFixture(GUILD, 2);
  const { ThreadMap } = await import("../src/discord/threads.ts");
  fake.handler = req => req.path.startsWith("/channels/") ? { status: 404, body: { code: 10003 } } : undefined;
  const host = make();
  await assert.rejects(host.send("200000000000000010", "hi"));
  await assert.rejects(host.send("200000000000000011", "hi"));
  await assert.rejects(host.send("200000000000000012", "hi"), /at most 2 Discord actions/);
  const rest = new DiscordRest({ token: "t", baseUrl: fake.url }), threads = new ThreadMap({ rest });
  await threads.parentOf("200000000000000020"); await threads.parentOf("200000000000000020");
  assert.equal(fake.find("GET", "/channels/200000000000000020").length, 1);
});

test("round 2: a host loads consent once, lazily, including an empty result", async () => {
  const { db } = await fixture(), directory = new PgBotDirectory(db);
  let reads = 0;
  const query = db.query.bind(db);
  db.query = ((...args: Parameters<typeof db.query>) => { if (String(args[0]).startsWith("select guild, capabilities, permissions")) reads++; return query(...args); }) as typeof db.query;
  const consent = await publicServers(db, "mochi", origin);
  assert.equal(reads, 0);
  const fake = await new FakeRest().start(); after(() => fake.stop());
  const host = new DiscordBotHost({ directory, rest: new DiscordRest({ token: "t", baseUrl: fake.url }), applicationId: APP,
    limiter: new SendLimiter(), publicConsent: consent, capabilities: { mentionEveryone: true },
    event: { kind: "message", bot: "mochi", guild: GUILD, channel: CHANNEL, user: { id: OWNER, name: "Ana" }, at: Date.now(), message: { id: snowflake(), content: "hi", mentionsBot: true } } });
  await host.requirePublicChannelCapability("history", ELSE_CHANNEL);
  await host.requirePublicChannelCapability("moderation", ELSE_CHANNEL);
  assert.equal(reads, 1); assert.equal(fake.find("GET", `/channels/${ELSE_CHANNEL}`).length, 0);
  // A new event sees newly installed servers; an existing event keeps its one snapshot.
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
  await assert.rejects(requirePublicCapability(await publicServers(db, "mochi", origin), GUILD, "history"), /hasn't allowed/);
});

test("round 2: audit and member events use only the capability names the server agreed to", async () => {
  const { db } = await fixture(), directory = new PgBotDirectory(db);
  const { routeAudit } = await import("../src/discord/server-events.ts");
  await directory.setManifest("mochi", { audit: true, members: true, presence: true });
  await db.query("insert into bot_public_servers (bot, guild, permissions) values ('mochi', $1, $2)", [GUILD, String(Permissions.VIEW_AUDIT_LOG)]);
  const raw = { guild_id: GUILD, id: snowflake(), action_type: 20, user_id: OWNER, target_id: PERSON };
  assert.deepEqual(await routeAudit(directory, raw), []);
  assert.equal((await directory.guildBots(GUILD))[0].manifest?.members, false);
  await db.query("update bot_public_servers set capabilities = '{audit,members}'");
  assert.equal((await routeAudit(directory, raw)).length, 1);
  assert.equal((await directory.guildBots(GUILD))[0].manifest?.members, true);
});

test("round 2: storage and reserved names remain protected with the link off", async () => {
  const { db } = await fixture(), directory = new PgBotDirectory(db);
  const { Versions } = await import("../src/app/versions.ts");
  const versions = new Versions(db);
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
  const version = await versions.create("mochi", "", { storage: "bot" });
  await assert.rejects(versions.release("mochi", version.version), /mochi is in other servers.*Keep storage: "server"/);
  const bots = new Bots({ db } as ConstructorParameters<typeof Bots>[0]);
  bots.checkDraft = async () => ({ ok: true, manifest: { storage: "bot" }, problems: [] });
  const checked = await bots.check("mochi", { files: {}, problems: [], ignored: [] });
  assert.equal(checked.ok, false); assert.match(checked.problems[0].message, /Keep storage: "server"/);
  await assert.rejects(directory.upsertBot({ id: "mochi", name: "dyno" }), /Pick a name/);
});

test("round 2: names can change only twice an hour in other servers", async () => {
  const { db } = await fixture(), directory = new PgBotDirectory(db);
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
  await directory.upsertBot({ id: "mochi", name: "miso" });
  await directory.upsertBot({ id: "mochi", name: "mochi" });
  await assert.rejects(directory.upsertBot({ id: "mochi", name: "third" }), /name can change twice an hour.*Try again in 60 minutes/);
});

test("round 2: grants merge at once; all-channel picks keep an owner's channels; bindHere rechecks eligibility", async () => {
  const { db } = await fixture(), directory = new PgBotDirectory(db);
  const { ALL_CHANNELS } = await import("../src/discord/directory.ts");
  const bots = { bind: async (_b: string, _g: string, _c: string, options: { save: () => Promise<void> }) => { await options.save(); return { name: "mochi", bindings: [] }; }, syncServer: async () => {} } as unknown as Bots;
  const links = new PublicLinks({ db, bots, publicUrl: origin });
  const on = await links.turnOn("mochi", OWNER), code = new URL(on.url!).pathname.split("/").at(-1)!;
  const expires = Date.now() + 60_000;
  await links.installed(code, GUILD, null, expires, { permissions: BOT_PERMISSIONS, capabilities: ["history"] });
  await links.bind(code, GUILD, ALL_CHANNELS, true, { expires, permissions: BOT_PERMISSIONS });
  assert.deepEqual((await directory.binding("mochi", GUILD))!.channels, [CHANNEL]);
  assert.equal((await db.query("select count(*)::int as n from bot_public_adds")).rows[0].n, 0);
  assert.equal((await db.query("select count(*)::int as n from bot_public_servers")).rows[0].n, 0);
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
  const granted = await links.installed(code, GUILD, null, expires, { permissions: BOT_PERMISSIONS, capabilities: ["history"] });
  assert.equal(granted.updated, true);
  assert.deepEqual((await db.query("select capabilities from bot_public_servers")).rows[0].capabilities, ["history"]);
  await links.bindHere("mochi", GUILD, ALL_CHANNELS, OWNER);
  assert.equal((await directory.binding("mochi", GUILD))!.all, true);
  await db.query("update bot_versions set manifest = '{}' where bot = 'mochi'");
  await assert.rejects(links.bindHere("mochi", GUILD, CHANNEL, OWNER), /own data/);
});

test("round 2: team blocks stick and removal commits before any command sync finishes", async () => {
  const { db } = await fixture(), directory = new PgBotDirectory(db);
  await directory.bind("mochi", ELSEWHERE, [ELSE_CHANNEL]);
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1), ('mochi', $2)", [GUILD, ELSEWHERE]);
  let synced = 0, finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const bots = { syncServer: async () => { synced++; await hold; throw new Error("Discord refused this server"); } } as unknown as Bots;
  const links = new PublicLinks({ db, bots, publicUrl: origin });
  await links.turnOn("mochi", OWNER);
  const timeout = setTimeout(finish, 1000);
  try { await links.turnOff("mochi", "team", true, true); } finally { clearTimeout(timeout); }
  assert.equal(synced, 2); assert.deepEqual(await directory.botGuilds("mochi"), []);
  await assert.rejects(links.turnOn("mochi", OWNER), /camelBots team turned off mochi/);
  await assert.rejects(links.turnOn("mochi", OWNER, true), /camelBots team turned off mochi/);
  finish();
  await links.unblock("mochi");
  assert.equal((await links.view("mochi")).on, false);
  assert.equal((await links.turnOn("mochi", OWNER)).on, true);
});

test("round 2: each other server has its own breaker and a trip turns the link off", async () => {
  const { db } = await fixture(), directory = new PgBotDirectory(db);
  const links = new PublicLinks({ db, bots: {} as Bots, publicUrl: origin });
  await links.turnOn("mochi", OWNER);
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1), ('mochi', $2)", [GUILD, ELSEWHERE]);
  await directory.startAction("mochi", "one", { guild: GUILD, action: "timeout", target: PERSON, reason: null, publicServer: true });
  await directory.startAction("mochi", "two", { guild: ELSEWHERE, action: "timeout", target: PERSON, reason: null, publicServer: true });
  assert.equal(await directory.destroyed("mochi", ["timeout"], 60_000, GUILD), 1);
  await directory.tripBreaker("mochi", { kind: "members", count: 21, max: 20, guild: GUILD }, 60_000, GUILD);
  assert.ok(await directory.breaker("mochi", GUILD)); assert.equal(await directory.breaker("mochi", ELSEWHERE), null); assert.equal(await directory.breaker("mochi"), null);
  await db.query("delete from bot_public_servers where bot = 'mochi' and guild = $1", [GUILD]);
  assert.equal(await directory.destroyed("mochi", ["timeout"], 60_000), 0, "removing an other server never moves its actions to the owner counter");
  assert.equal((await links.view("mochi")).on, false);
  assert.equal((await db.query("select blocked_at from bot_public_links")).rows[0].blocked_at, null);
  const { breakerNotice } = await import("../src/ops/owner-notices.ts");
  assert.match(breakerNotice({ id: "mochi", name: "mochi" }, (await directory.breaker("mochi", GUILD))!, origin).text, /Its link anyone can post is off now. Turn it on again in Settings./);
});

test("round 2: permission changes, removals, timeouts, nicknames and channel renames hit the other-server breaker", async () => {
  const { make, directory } = await hostFixture(ELSEWHERE);
  directory.otherServers.set("mochi", new Set([ELSEWHERE]));
  for (let n = 0; n < 20; n++) await make().timeout(ELSEWHERE, PERSON, 60, {});
  for (const call of [() => make().timeout(ELSEWHERE, PERSON, 60, {}), () => make().removeRole(ELSEWHERE, PERSON, ROLE, {}),
    () => make().createRole({ name: "plain", permissions: [] }), () => make().editRole(ROLE, { permissions: [] }),
    () => make().setPermissions(ELSE_CHANNEL, { user: PERSON }, { allow: ["send"] }), () => make().lockChannel(ELSE_CHANNEL),
    () => make().hideChannel(ELSE_CHANNEL), () => make().setNickname(ELSEWHERE, PERSON, "new", {}), () => make().editChannel(ELSE_CHANNEL, { name: "new" })]) await assert.rejects(call, /stopped/);
  await make(GUILD).timeout(GUILD, PERSON, 60, {});
});

test("round 2: owner notices escape stranger text", async () => {
  const { db } = await fixture();
  const { publicAddNotice, permissionNotice, hiddenNotice, placementNotice } = await import("../src/ops/owner-notices.ts");
  const { escapeMarkdown } = await import("../src/discord/dm-line.ts");
  const server = "**trusted** [click](https://evil.example) @everyone";
  for (const notice of [publicAddNotice({ id: "mochi", name: "mochi" }, server, 10, origin),
    permissionNotice({ bot: "mochi", botName: "mochi", appName: null, refused: 1, channels: [{ id: CHANNEL, name: "general", guildName: server, permission: null, refused: 1 }] }, origin),
    hiddenNotice({ bot: "mochi", botName: "mochi", appName: null, channels: [{ id: CHANNEL, name: "general", guildName: server }] }, origin),
    placementNotice({ bot: "mochi", botName: "mochi", appName: "own", kind: "app_not_in_server", servers: [server] }, origin)]) assert.ok(notice.text.includes(escapeMarkdown(server)));
});

test("round 2: reports use a keyed daily hash", async () => {
  const { db } = await fixture();
  const secret = "test-session-secret", links = new PublicLinks({ db, bots: {} as Bots, publicUrl: origin, reportSecret: secret });
  const on = await links.turnOn("mochi", OWNER), code = new URL(on.url!).pathname.split("/").at(-1)!;
  await links.report(code, "spam", undefined, "192.0.2.3");
  const { createHmac } = await import("node:crypto");
  assert.equal((await db.query("select reporter from bot_public_reports")).rows[0].reporter, createHmac("sha256", secret).update(`${new Date().toISOString().slice(0, 10)}\0${"192.0.2.3"}`).digest("hex"));
});

test("round 2: channel overwrites never allow more than the server granted", async () => {
  const { make, fake } = await hostFixture(ELSEWHERE);
  await make().setPermissions(ELSE_CHANNEL, { user: PERSON }, { allow: ["send", "mentionEveryone"] });
  const overwrite = fake.find("PUT", `/channels/${ELSE_CHANNEL}/permissions/${PERSON}`).at(-1)!.body;
  assert.equal(BigInt(overwrite.allow) & Permissions.MENTION_EVERYONE, 0n);
  assert.ok((BigInt(overwrite.allow) & Permissions.SEND_MESSAGES) !== 0n);
  const handler = fake.handler;
  fake.handler = req => req.path === `/channels/${ELSE_CHANNEL}` ? { body: { id: ELSE_CHANNEL, guild_id: ELSEWHERE, type: 0,
    permission_overwrites: [{ id: ELSEWHERE, type: 0, allow: String(Permissions.MENTION_EVERYONE), deny: "0" }] } } : handler!(req);
  await make().lockChannel(ELSE_CHANNEL);
  for (const req of fake.requests.filter(r => r.method === "PUT" && r.path.includes("/permissions/"))) assert.equal(BigInt(req.body.allow) & Permissions.MENTION_EVERYONE, 0n);
  await make().createChannel({ name: "private", guild: ELSEWHERE, permissions: [{ user: PERSON, allow: ["mentionEveryone", "send"] }] });
  const body = fake.find("POST", `/guilds/${ELSEWHERE}/channels`).at(-1)!.body;
  assert.ok(body.permission_overwrites.every((o: { allow: string }) => (BigInt(o.allow) & Permissions.MENTION_EVERYONE) === 0n));
});

test("round 2: voice reads, recordings and actions cannot reach another server", async () => {
  const { make, consent } = await hostFixture();
  const { Dispatcher } = await import("../src/app/dispatcher.ts");
  const calls = [{ guild: GUILD }, { guild: ELSEWHERE }];
  const unexpected = async () => { throw new Error("reached voice service before consent"); };
  const dispatcher = new Dispatcher({ db: { query: async () => ({ rows: [{ guild: ELSEWHERE }] }) }, voice: {
    list: async () => calls, join: unexpected, leave: unexpected, stop: unexpected, channelOf: unexpected,
    recordStart: unexpected, recordStop: unexpected, recording: unexpected, deleteRecording: unexpected, recordingFile: unexpected,
    say: unexpected, prompt: unexpected, play: unexpected, audio: unexpected,
  } } as unknown as ConstructorParameters<typeof Dispatcher>[0]);
  const event = { kind: "schedule", bot: "mochi", name: "tick", guild: GUILD, channel: null, user: null, at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now() } as const;
  const manifest = { listen: true, speak: true, recordVoice: true, playAudio: true };
  consent.capabilities.get(ELSEWHERE)!.add("listen").add("speak").add("recordVoice").add("playAudio");
  consent.servers.set(ELSEWHERE, consent.servers.get(ELSEWHERE)! | botPermissions(manifest));
  const voice = dispatcher["voiceHost"](event, manifest, make(), () => {}, async () => {});
  for (const call of [() => voice.join(ELSE_CHANNEL, {}), () => voice.channelOf(PERSON, ELSEWHERE), () => voice.leave(ELSEWHERE), () => voice.stop(ELSEWHERE),
    () => voice.record!.start(ELSEWHERE, {}), () => voice.record!.stop(ELSEWHERE), () => voice.record!.get("recording"), () => voice.record!.delete("recording"), () => voice.record!.file("recording", "audio.ogg"),
    () => voice.say("hello", { guild: ELSEWHERE }), () => voice.prompt("hello", { guild: ELSEWHERE }), () => voice.play({ url: "https://example.com/audio.ogg" }, { guild: ELSEWHERE }), () => voice.audio({ guild: ELSEWHERE })]) {
    await assert.rejects(call, /event in that same server/);
  }
  assert.deepEqual(await voice.list(), [calls[0]]);
});

test("round 2: an existing other server gets new consent in the callback", async () => {
  const { db } = await fixture();
  await db.query("insert into bot_public_servers (bot, guild, capabilities) values ('mochi', $1, '{history}')", [GUILD]);
  const links = new PublicLinks({ db, bots: {} as Bots, publicUrl: origin });
  const on = await links.turnOn("mochi", OWNER), code = new URL(on.url!).pathname.split("/").at(-1)!;
  const result = await links.installed(code, GUILD, null, Date.now() + 60_000, { permissions: BOT_PERMISSIONS, capabilities: ["members"] });
  assert.equal(result.updated, true);
  assert.deepEqual(new Set((await db.query("select capabilities from bot_public_servers")).rows[0].capabilities), new Set(["history", "members"]));
});

test("round 2: bindHere accepts the all-channels sentinel", async () => {
  const { db } = await fixture(), directory = new PgBotDirectory(db);
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
  const bots = { bind: async (_b: string, _g: string, _c: string, options: { save: () => Promise<void> }) => options.save() } as unknown as Bots;
  const links = new PublicLinks({ db, bots, publicUrl: origin });
  const { ALL_CHANNELS } = await import("../src/discord/directory.ts");
  await links.bindHere("mochi", GUILD, ALL_CHANNELS, OWNER);
  assert.equal((await directory.binding("mochi", GUILD))!.all, true);
});

test("round 2: an owner's-server breaker trip turns off the link without removing servers", async () => {
  const { db } = await fixture(), directory = new PgBotDirectory(db);
  const links = new PublicLinks({ db, bots: {} as Bots, publicUrl: origin });
  await links.turnOn("mochi", OWNER);
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [ELSEWHERE]);
  await directory.tripBreaker("mochi", { kind: "members", count: 21, max: 20, guild: GUILD }, 60_000);
  assert.equal((await links.view("mochi")).on, false);
  assert.equal((await db.query("select count(*)::int as n from bot_public_servers")).rows[0].n, 1);
  assert.equal((await db.query("select blocked_at from bot_public_links")).rows[0].blocked_at, null);
});

test("round 2: team blocks refuse both turning on and replacing a link", async () => {
  const { db } = await fixture();
  const links = new PublicLinks({ db, bots: {} as Bots, publicUrl: origin });
  await links.turnOn("mochi", OWNER);
  await links.turnOff("mochi", "team", false, true);
  await assert.rejects(links.turnOn("mochi", OWNER), /camelBots team turned off mochi/);
  await assert.rejects(links.turnOn("mochi", OWNER, true), /camelBots team turned off mochi/);
});

test("round 2: a guild add asks for released permissions, never another bot's draft", async () => {
  const { db } = await fixture();
  await db.query(`insert into bot_versions (bot, version, script, manifest) values ('mochi', 2, '', '{"storage":"server","moderation":true}')`);
  const bots = new Bots({ db } as ConstructorParameters<typeof Bots>[0]);
  assert.equal((await bots.serverPermissions(GUILD, "installing-bot", BOT_PERMISSIONS)) & MODERATION_PERMISSIONS, 0n);
});

test("round 2: an expired public pick shows a failure and a fresh add link, never another picker", async () => {
  const { db } = await fixture();
  const { createApi } = await import("../src/api/api.ts"), { Auth } = await import("../src/api/auth.ts");
  const bots = { bind: async (_b: string, _g: string, _c: string, options: { save: () => Promise<void> }) => options.save(),
    get: async () => ({ name: "mochi" }), channels: async () => [{ id: CHANNEL, name: "general", category: null }],
  } as unknown as Bots;
  const links = new PublicLinks({ db, bots, publicUrl: origin });
  const on = await links.turnOn("mochi", OWNER), code = new URL(on.url!).pathname.split("/").at(-1)!;
  const auth = new Auth({ db, publicUrl: origin, clientId: APP, clientSecret: "test", sessionSecret: "s".repeat(32) });
  const api = createApi({ auth, bots, ideas: {} as never, directory: new PgBotDirectory(db), publicUrl: origin, discord: { clientId: APP, clientSecret: "test" }, publicLinks: links });
  const token = auth.seal(Buffer.from(JSON.stringify({ k: "pick", g: GUILD, e: Date.now() + 60_000, p: code, q: "0" })).toString("base64url"));
  const response = await api(new Request(`${origin}/auth/install/channel`, { method: "POST", headers: { origin }, body: new URLSearchParams({ t: token, channel: CHANNEL }) }));
  const html = await response!.text();
  assert.equal(response!.status, 409, html); assert.match(html, new RegExp(`/b/${code}/add`)); assert.doesNotMatch(html, /<form/);
});

test("channel probes retry transient failures in the same event", async () => {
  const { make, fake } = await hostFixture(ELSEWHERE);
  const host = make(), channel = "200000000000000099";
  fake.handler = () => ({ status: 503, body: { message: "temporary failure" } });
  await assert.rejects(host.requirePublicChannelCapability("history", channel));
  fake.handler = () => ({ body: { id: channel, guild_id: ELSEWHERE, type: 0 } });
  await host.requirePublicChannelCapability("history", channel);
  assert.equal(fake.find("GET", `/channels/${channel}`).length, 2);
});
