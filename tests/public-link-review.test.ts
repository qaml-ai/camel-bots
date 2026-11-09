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
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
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
});

test("VoiceCalls.join checks Connect and Speak before any gateway or realtime work", async () => {
  const { db } = await fixture(), fake = await new FakeRest().start();
  after(() => fake.stop());
  fake.handler = req => req.path === `/channels/${CHANNEL}` ? { body: { id: CHANNEL, guild_id: GUILD, type: 2 } } : undefined;
  await db.query("insert into bot_public_servers (bot, guild) values ('mochi', $1)", [GUILD]);
  const voice = new VoiceCalls({ db, directory: new PgBotDirectory(db), node: "test", sharedAppId: APP, internalSecret: "test",
    accept: async () => true, webhookSecret: "test", camelRun: { url: "http://127.0.0.1:1", apiKey: "test" }, restOf: async () => new DiscordRest({ token: "test", baseUrl: fake.url }) });
  await assert.rejects(voice.join("mochi", CHANNEL), /hasn't allowed mochi to listen/);
  await db.query("update bot_public_servers set permissions = $1", [String(Permissions.CONNECT)]);
  invalidatePublicServers(db, "mochi");
  await assert.rejects(voice.join("mochi", CHANNEL, { speak: true }), /hasn't allowed mochi to speak/);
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
