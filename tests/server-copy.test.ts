import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "../src/api/http.ts";
import { PreviewServer } from "../src/app/preview-server.ts";
import { COPY_TTL_MS, NotAddedError, PgServerCopies, copyPermissions, type CopySource, type ServerCopy } from "../src/app/server-copy.ts";
import { CHANNEL_OBFUSCATED, Permissions, snowflakeTime } from "../src/discord/api.ts";
import { appInstallUrl } from "../src/discord/apps.ts";
import { BOT_PERMISSIONS, SHARED_APP_PERMISSIONS } from "../src/discord/install.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { COMMAND_PERMISSIONS } from "../src/types.ts";
import { FakeRest, type FakeResponse, type RecordedRequest } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const OWNER = "300000000000000001", OTHER = "300000000000000002";
const APP = "500000000000000001", APP_USER = "500000000000000009";
const OWN_APP = "500000000000000002", OWN_USER = "500000000000000008";
const GUILD = "100000000000000001", SECOND = "100000000000000002", THIRD = "100000000000000003", UNKNOWN = "100000000000000004";
const GENERAL = "200000000000000001", CATEGORY = "200000000000000002", VOICE = "200000000000000003";
const PRIVATE = "200000000000000004", SECRET = "200000000000000005", HIDDEN = "200000000000000006";
const ROLE = "400000000000000001", ADMIN = "400000000000000002", APP_ROLE = "400000000000000003";
const BOT = "copy1", OWN_BOT = "own1";
const NAMES: Record<string, string> = { [GUILD]: "Cozy Corner", [SECOND]: "Another Place", [THIRD]: "Quiet Place" };
const deny = (id: string) => ({ id, type: 0, allow: "0", deny: String(Permissions.VIEW_CHANNEL) });
const allow = (id: string) => ({ id, type: 0, allow: String(Permissions.VIEW_CHANNEL), deny: "0" });
const roles = (guild: string) => [
  { id: guild, name: "@everyone", position: 0, permissions: String(Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES) },
  { id: ROLE, name: "Members", position: 1, mentionable: true, permissions: String(Permissions.KICK_MEMBERS | Permissions.READ_MESSAGE_HISTORY) },
  { id: ADMIN, name: "Admins", position: 3, permissions: String(Permissions.ADMINISTRATOR) },
  { id: APP_ROLE, name: "Bot", position: 2, managed: true, permissions: String(Permissions.MANAGE_ROLES) },
];
const channels = (guild: string) => [
  { id: VOICE, type: 2, name: "Real voice", parent_id: CATEGORY, position: 0 },
  { id: SECRET, type: 0, name: "secret", parent_id: CATEGORY, position: 3, permission_overwrites: [deny(guild), allow(ROLE)] },
  { id: PRIVATE, type: 0, name: "staff", parent_id: CATEGORY, position: 2, permission_overwrites: [deny(guild), allow(APP_ROLE)] },
  { id: GENERAL, type: 0, name: "general", parent_id: CATEGORY, position: 1, topic: "Welcome", rate_limit_per_user: 5 },
  { id: HIDDEN, type: 0, name: "___hidden___", flags: CHANNEL_OBFUSCATED, position: 4 },
  { id: CATEGORY, type: 4, name: "Talk", position: 0 },
];

const db = (await testDatabase()).pool();
const directory = new PgBotDirectory(db);
const server = new PreviewServer(db);
const fake = await new FakeRest().start();
const ownFake = await new FakeRest().start();
after(async () => { await Promise.all([fake.stop(), ownFake.stop()]); });
const rest = new DiscordRest({ token: "unused", baseUrl: fake.url, maxRetries: 0, globalPerSecond: 1000 });
const ownRest = new DiscordRest({ token: "unused", baseUrl: ownFake.url, maxRetries: 0, globalPerSecond: 1000 });
const failures = new Map<string, FakeResponse>();
let now = 1_000, unavailable = false;
let copies: PgServerCopies;

async function addBot(bot: string, owner = OWNER, app: string | null = null) {
  await db.query("insert into discord_bots (bot, name, app) values ($1, $1, $2)", [bot, app]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);
}
async function bind(bot: string, ...guilds: string[]) {
  for (const guild of guilds) await db.query("insert into discord_bindings (bot, guild, channels) values ($1, $2, $3)", [bot, guild, [GENERAL]]);
}
async function pick(guild: string | null, bot = BOT) {
  await db.query("insert into preview_copies (bot, guild) values ($1, $2) on conflict (bot) do update set guild = excluded.guild", [bot, guild]);
}
async function installed(guild: string, app: string | null = null, present = true, name = NAMES[guild] ?? "Other server") {
  if (app === null) await db.query(`insert into discord_guilds (guild, name, installed) values ($1, $2, $3)
    on conflict (guild) do update set name = excluded.name, installed = excluded.installed`, [guild, name, present]);
  else await db.query(`insert into app_guilds (app, guild, name, installed) values ($1, $2, $3, $4)
    on conflict (app, guild) do update set name = excluded.name, installed = excluded.installed`, [app, guild, name, present]);
}
function handler(me: string) {
  return (req: RecordedRequest): FakeResponse => {
    const path = req.path.split("?")[0]!;
    if (failures.has(path)) return failures.get(path)!;
    if (path === "/users/@me") return { body: { id: me } };
    const match = path.match(/^\/guilds\/(\d+)(.*)$/);
    if (!match || !NAMES[match[1]!]) return { status: 404, body: { code: 10004 } };
    const [, guild, suffix] = match as [string, string, string];
    if (!suffix) return { body: {
      id: guild, name: NAMES[guild], icon: "server-icon", owner_id: OTHER, system_channel_id: GENERAL,
      approximate_member_count: 100, approximate_presence_count: 20, premium_tier: 1, premium_subscription_count: 2,
    } };
    if (suffix === "/channels") return { body: channels(guild) };
    if (suffix === "/roles") return { body: roles(guild) };
    if (suffix === `/members/${me}`) return { body: { roles: [guild, APP_ROLE] } };
    if (suffix === `/members/${OWNER}`) return { body: { roles: [ROLE] } };
    if (suffix === `/members/${OTHER}`) return { body: { roles: [ADMIN] } };
    return { status: 404, body: { code: 10007 } };
  };
}
const copied = (source: CopySource, guild = GUILD, chosen = false) => assert.deepEqual(source, {
  kind: "copy", guild, name: NAMES[guild], iconUrl: `https://cdn.discordapp.com/icons/${guild}/server-icon.png?size=256`, chosen,
});
const madeUp = { kind: "made-up", chosen: false };

beforeEach(async () => {
  await db.query("delete from app_bots; delete from discord_bots; delete from discord_apps; delete from discord_guilds; delete from users");
  await db.query("insert into users (id, name) values ($1, 'Owner'), ($2, 'Other')", [OWNER, OTHER]);
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status)
    values ($1, $2, $3, 'My App', 'unused', 'unused', 'ready')`, [OWN_APP, OWNER, OWN_USER]);
  await addBot(BOT);
  await addBot(OWN_BOT, OWNER, OWN_APP);
  now = 1_000;
  unavailable = false;
  failures.clear();
  fake.requests.length = 0;
  ownFake.requests.length = 0;
  fake.handler = handler(APP_USER);
  ownFake.handler = handler(OWN_USER);
  copies = new PgServerCopies({ db, directory, rest, sharedAppId: APP, server, now: () => now, apps: {
    client: async applicationId => {
      assert.equal(applicationId, OWN_APP);
      if (unavailable) throw new Error("Unavailable");
      return { applicationId, rest: ownRest, botUserId: OWN_USER, generation: 1, token: "unused" };
    },
  } });
});

test("unknown bots and another person's bots do not expose a copy or choices", async () => {
  await bind(BOT, GUILD);
  for (const [owner, bot] of [[OTHER, BOT], [OWNER, "missing"]]) {
    assert.deepEqual(await copies.read(owner!, bot!), { source: madeUp, copy: null });
    assert.deepEqual(await copies.known(owner!, bot!), []);
    assert.deepEqual(await copies.choices(owner!, bot!, [{ id: GUILD, name: "Cozy Corner", icon: null }]), []);
    await assert.rejects(copies.choose(owner!, bot!, GUILD), error => error instanceof ApiError && error.status === 404 && error.code === "not_found" && error.message === "No such bot");
  }
  assert.equal(fake.requests.length, 0);
});

test("a picked server takes precedence over bindings; a made-up pick stops copying", async () => {
  await bind(BOT, GUILD);
  await pick(SECOND);
  copied(await copies.source(OWNER, BOT), SECOND, true);
  await pick(null);
  const count = fake.requests.length;
  assert.deepEqual(await copies.read(OWNER, BOT), { source: { kind: "made-up", chosen: true }, copy: null });
  assert.equal(fake.requests.length, count);
});

test("without a pick, one bound server is copied and two use the made-up server", async () => {
  await bind(BOT, GUILD);
  copied(await copies.source(OWNER, BOT));
  await addBot("sibling1");
  await bind("sibling1", GUILD);
  await bind(BOT, SECOND);
  assert.deepEqual(await copies.source(OWNER, BOT), madeUp, "a bound bot does not fall back to its siblings");
});

test("an unbound bot uses exactly one distinct server of the owner's other bots on the same app", async () => {
  assert.deepEqual(await copies.source(OWNER, BOT), madeUp);
  await bind(OWN_BOT, SECOND);
  await addBot("outsider", OTHER);
  await bind("outsider", THIRD);
  assert.deepEqual(await copies.source(OWNER, BOT), madeUp, "other apps and owners do not count");
  await addBot("sibling1");
  await addBot("sibling2");
  await bind("sibling1", GUILD);
  await bind("sibling2", GUILD);
  copied(await copies.source(OWNER, BOT));
  await bind("sibling2", SECOND);
  assert.deepEqual(await copies.source(OWNER, BOT), madeUp);
  await db.query("delete from discord_bindings where bot = $1", [OWN_BOT]);
  assert.deepEqual(await copies.source(OWNER, OWN_BOT), madeUp, "an own app does not copy a shared app's servers");
});

test("the copy has live channel order and visibility, sorted roles, the app's role and server details", async () => {
  await bind(BOT, GUILD);
  const { source, copy } = await copies.read(OWNER, BOT);
  copied(source);
  assert.ok(copy);
  assert.equal(copy.guild, GUILD);
  assert.equal(copy.readAt, now);
  assert.deepEqual(copy.server, {
    id: GUILD, name: "Cozy Corner", icon: `https://cdn.discordapp.com/icons/${GUILD}/server-icon.png?size=256`,
    owner: OTHER, members: 100, online: 20, boosts: 2, level: 1, systemChannel: GENERAL, createdAt: snowflakeTime(GUILD),
  });
  assert.deepEqual(copy.channels.map(channel => [channel.id, channel.type, channel.category]), [
    [CATEGORY, "category", null], [GENERAL, "text", CATEGORY], [PRIVATE, "text", CATEGORY], [VOICE, "voice", CATEGORY],
  ]);
  assert.ok(copy.channels.every(channel => channel.guild === GUILD));
  assert.equal(copy.channels[1]!.topic, "Welcome");
  assert.equal(copy.channels[1]!.slowmode, 5);
  assert.deepEqual(copy.roles.map(role => [role.id, role.permissions]), [
    [ADMIN, ["administrator"]], [APP_ROLE, ["manageRoles"]], [ROLE, ["history", "kick"]], [GUILD, ["view", "send"]],
  ]);
  assert.deepEqual(copy.botRole, { id: APP_ROLE, name: "Bot", position: 2 });
  assert.deepEqual(copy.ownerRoles, [ROLE]);
  assert.equal(fake.find("GET", `/guilds/${GUILD}?with_counts=true`).length, 1);
  assert.ok(fake.requests.every(request => request.method === "GET"));
});

test("own apps read through their own client and bot user", async () => {
  await bind(OWN_BOT, GUILD);
  const { copy } = await copies.read(OWNER, OWN_BOT);
  assert.ok(copy);
  assert.deepEqual(copy.ownerRoles, [ROLE]);
  assert.equal(fake.requests.length, 0);
  assert.equal(ownFake.find("GET", "/users/@me").length, 0);
  assert.equal(ownFake.find("GET", `/guilds/${GUILD}/members/${OWN_USER}`).length, 1);
});

test("a missing person has null ownerRoles; missing role lists give no highest app role", async () => {
  await bind(BOT, GUILD);
  failures.set(`/guilds/${GUILD}/members/${APP_USER}`, { body: {} });
  for (const response of [{ status: 404, code: 0 }, { status: 400, code: 10007 }, { status: 400, code: 10013 }]) {
    failures.set(`/guilds/${GUILD}/members/${OWNER}`, { status: response.status, body: { code: response.code } });
    const { copy } = await copies.read(OWNER, BOT);
    assert.ok(copy);
    assert.equal(copy.ownerRoles, null);
    assert.equal(copy.botRole, null);
    now += COPY_TTL_MS;
  }
});

test("a picked server whose app is gone fails open with its remembered name and logs no names", async t => {
  const logs: string[] = [];
  t.mock.method(console, "error", (line: string) => logs.push(line));
  await pick(GUILD);
  await installed(GUILD, null, false);
  for (const status of [403, 404]) {
    failures.set(`/guilds/${GUILD}`, { status, body: { code: 50001, message: "private error text" } });
    assert.deepEqual(await copies.read(OWNER, BOT), {
      source: { kind: "made-up", chosen: true, problem: "camelBot isn't in Cozy Corner anymore", tried: { name: "Cozy Corner", app: "camelBot", gone: true } }, copy: null,
    });
  }
  assert.equal(fake.find("GET", `/guilds/${GUILD}?with_counts=true`).length, 2, "failed copies are not cached");
  assert.deepEqual(logs.map(line => JSON.parse(line)), [403, 404].map(status => ({ type: "server_copy_failed", bot: BOT, guild: GUILD, app: null, status, code: 50001 })));
  assert.ok(logs.every(line => !/Cozy Corner|private error text/.test(line)));
  failures.delete(`/guilds/${GUILD}`);
  copied(await copies.source(OWNER, BOT), GUILD, true);
});

test("an own app's failed copy uses its own app and server names; unnamed servers use that server", async t => {
  t.mock.method(console, "error", () => {});
  await pick(GUILD, OWN_BOT);
  await installed(GUILD, null, false, "Shared name");
  await installed(GUILD, OWN_APP, false, "Own server");
  failures.set(`/guilds/${GUILD}`, { status: 403, body: { code: 50001 } });
  assert.deepEqual(await copies.source(OWNER, OWN_BOT), { kind: "made-up", chosen: true, problem: "My App isn't in Own server anymore", tried: { name: "Own server", app: "My App", gone: true } });
  await db.query("delete from app_guilds where app = $1", [OWN_APP]);
  assert.deepEqual(await copies.source(OWNER, OWN_BOT), { kind: "made-up", chosen: true, problem: "My App isn't in that server anymore", tried: { name: "that server", app: "My App", gone: true } });
});

test("other Discord failures and unusable own apps fail open without saying the app left", async t => {
  t.mock.method(console, "error", () => {});
  await bind(BOT, GUILD);
  await installed(GUILD);
  failures.set(`/guilds/${GUILD}/roles`, { status: 500, body: {} });
  assert.deepEqual(await copies.read(OWNER, BOT), {
    source: { kind: "made-up", chosen: false, problem: "Couldn't copy Cozy Corner just now", tried: { name: "Cozy Corner", app: "camelBot", gone: false } }, copy: null,
  });
  failures.clear();
  copied(await copies.source(OWNER, BOT));
  now += COPY_TTL_MS;
  failures.set(`/guilds/${GUILD}/members/${OWNER}`, { status: 403, body: { code: 50013 } });
  assert.deepEqual(await copies.source(OWNER, BOT), { kind: "made-up", chosen: false, problem: "Couldn't copy Cozy Corner just now", tried: { name: "Cozy Corner", app: "camelBot", gone: false } });
  await bind(OWN_BOT, SECOND);
  await installed(SECOND, OWN_APP);
  unavailable = true;
  assert.deepEqual(await copies.source(OWNER, OWN_BOT), { kind: "made-up", chosen: false, problem: "Couldn't copy Another Place just now", tried: { name: "Another Place", app: "My App", gone: false } });
});

test("copies and members are cached for 30 seconds, concurrent reads share them, and the app user is remembered", async () => {
  await bind(BOT, GUILD);
  const [first, second, third] = await Promise.all([copies.read(OWNER, BOT), copies.read(OWNER, BOT), copies.read(OWNER, BOT)]);
  assert.ok(first.copy);
  assert.deepEqual(second, first);
  assert.deepEqual(third, first);
  assert.equal(fake.requests.length, 6);
  now += COPY_TTL_MS - 1;
  assert.deepEqual(await copies.read(OWNER, BOT), first);
  assert.equal(fake.requests.length, 6);
  now++;
  const next = await copies.read(OWNER, BOT);
  assert.equal(next.copy?.readAt, now);
  assert.equal(fake.requests.length, 11);
  assert.equal(fake.find("GET", "/users/@me").length, 1);
});

test("guild data is shared across bots while members and own apps have separate cache entries", async () => {
  await bind(BOT, GUILD);
  await addBot("other1", OTHER);
  await bind("other1", GUILD);
  const a = await copies.read(OWNER, BOT);
  const b = await copies.read(OTHER, "other1");
  assert.deepEqual(a.copy?.ownerRoles, [ROLE]);
  assert.deepEqual(b.copy?.ownerRoles, [ADMIN]);
  assert.equal(fake.requests.length, 7);
  assert.equal(fake.find("GET", `/guilds/${GUILD}?with_counts=true`).length, 1);
  await bind(OWN_BOT, GUILD);
  await copies.read(OWNER, OWN_BOT);
  assert.equal(ownFake.requests.length, 5);
  assert.equal(fake.requests.length, 7);
});

test("a failed lookup of the shared app's user is tried again", async t => {
  t.mock.method(console, "error", () => {});
  await bind(BOT, GUILD);
  failures.set("/users/@me", { status: 500, body: {} });
  assert.equal((await copies.read(OWNER, BOT)).copy, null);
  failures.clear();
  copied(await copies.source(OWNER, BOT));
  assert.equal(fake.find("GET", "/users/@me").length, 2);
});

test("choose refuses an absent app with the app's add link and base permissions", async () => {
  await installed(UNKNOWN, null, false, "Missing Place");
  await installed(UNKNOWN, OWN_APP, false, "Own Missing Place");
  for (const status of [403, 404]) {
    failures.set(`/guilds/${UNKNOWN}`, { status, body: { code: 50001 } });
    await assert.rejects(copies.choose(OWNER, BOT, UNKNOWN), error => {
      assert.ok(error instanceof NotAddedError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "not_added");
      assert.equal(error.message, "camelBot isn't in Missing Place yet");
      const url = new URL(error.addUrl);
      assert.equal(url.searchParams.get("client_id"), APP);
      assert.equal(url.searchParams.get("guild_id"), UNKNOWN);
      assert.equal(url.searchParams.get("permissions"), String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS));
      assert.equal(url.searchParams.has("state"), false);
      return true;
    });
    await assert.rejects(copies.choose(OWNER, OWN_BOT, UNKNOWN), error => {
      assert.ok(error instanceof NotAddedError);
      assert.equal(error.message, "My App isn't in Own Missing Place yet");
      assert.equal(error.addUrl, appInstallUrl(OWN_APP, UNKNOWN));
      return true;
    });
  }
  assert.equal((await db.query("select * from preview_copies")).rowCount, 0);
});

test("choose accepts bindings, installed rows and a live join; uncertain reads get the benefit", async t => {
  t.mock.method(console, "error", () => {});
  await bind(BOT, GUILD);
  copied(await copies.choose(OWNER, BOT, GUILD), GUILD, true);
  assert.equal(fake.find("GET", `/guilds/${GUILD}`).length, 0, "a binding needs no join check");
  await installed(SECOND);
  copied(await copies.choose(OWNER, BOT, SECOND), SECOND, true);
  assert.equal(fake.find("GET", `/guilds/${SECOND}`).length, 0, "the installed row needs no join check");
  copied(await copies.choose(OWNER, BOT, THIRD), THIRD, true);
  assert.equal(fake.find("GET", `/guilds/${THIRD}`).length, 1, "Discord confirms a join before the gateway has recorded it");
  failures.set(`/guilds/${UNKNOWN}`, { status: 500, body: {} });
  assert.deepEqual(await copies.choose(OWNER, BOT, UNKNOWN), { kind: "made-up", chosen: true, problem: "Couldn't copy that server just now", tried: { name: "that server", app: "camelBot", gone: false } });
  assert.equal((await db.query("select guild from preview_copies where bot = $1", [BOT])).rows[0].guild, UNKNOWN);
  await installed(GUILD, OWN_APP);
  copied(await copies.choose(OWNER, OWN_BOT, GUILD), GUILD, true);
  assert.equal(ownFake.find("GET", `/guilds/${GUILD}`).length, 0);
  unavailable = true;
  assert.deepEqual(await copies.choose(OWNER, OWN_BOT, UNKNOWN), { kind: "made-up", chosen: true, problem: "Couldn't copy that server just now", tried: { name: "that server", app: "My App", gone: false } });
});

test("choosing another effective server drops only the current generation; choosing the same keeps it", async () => {
  await bind(BOT, GUILD);
  await installed(SECOND);
  await db.query("update app_bots set preview_generation = 7 where bot = $1", [BOT]);
  const seed = async (generation: number) => {
    const writes = server.writes(BOT, generation);
    await writes.channel({ id: "200000000000000099", label: "#made", channel: true });
    await writes.role({ id: "400000000000000099", name: "Made", color: 0, position: 1, managed: false, mentionable: false, hoist: false, permissions: [] });
    await writes.member(OWNER, "400000000000000099", true);
  };
  const count = async (generation: number) => (await db.query("select * from preview_server where bot = $1 and generation = $2", [BOT, generation])).rowCount;
  await seed(6);
  await seed(7);
  copied(await copies.choose(OWNER, BOT, GUILD), GUILD, true);
  assert.equal(await count(7), 3);
  copied(await copies.choose(OWNER, BOT, SECOND), SECOND, true);
  assert.equal(await count(7), 0);
  assert.equal(await count(6), 3);
  await seed(7);
  copied(await copies.choose(OWNER, BOT, SECOND), SECOND, true);
  assert.equal(await count(7), 3);
  assert.deepEqual(await copies.choose(OWNER, BOT, null), { kind: "made-up", chosen: true });
  assert.equal(await count(7), 0);
  await seed(7);
  await copies.choose(OWNER, BOT, null);
  assert.equal(await count(7), 3);
});

test("a failed copy is already the made-up server when deciding whether a choice drops state", async t => {
  t.mock.method(console, "error", () => {});
  await pick(GUILD);
  failures.set(`/guilds/${GUILD}`, { status: 403, body: {} });
  await server.writes(BOT, 1).channel({ id: GENERAL, label: "#made", channel: true });
  assert.deepEqual(await copies.choose(OWNER, BOT, null), { kind: "made-up", chosen: true });
  assert.equal((await server.read(BOT, 1)).channels.length, 1);
});

test("known lists ready servers by the owner's bot count then name, skipping missing names and other owners", async () => {
  await bind(BOT, GUILD);
  await installed(GUILD, null, false);
  await installed(SECOND);
  await installed(THIRD);
  await installed(UNKNOWN);
  await addBot("sibling1");
  await addBot("sibling2");
  await addBot("outsider", OTHER);
  await bind("sibling1", GUILD, SECOND, THIRD, "100000000000000005");
  await bind("sibling2", GUILD);
  await bind("outsider", UNKNOWN);
  assert.deepEqual(await copies.known(OWNER, BOT), [GUILD, SECOND, THIRD].map(guild => ({ guild, name: NAMES[guild], iconUrl: null, ready: true })));
  await installed(SECOND, null, false);
  assert.deepEqual((await copies.known(OWNER, BOT)).map(choice => choice.guild), [GUILD, THIRD]);
  assert.equal(fake.requests.length, 0);
});

test("own app known servers include its installed servers after the owner's used ones", async () => {
  await bind(BOT, GUILD, THIRD);
  await bind(OWN_BOT, SECOND);
  await installed(GUILD, OWN_APP);
  await installed(SECOND, OWN_APP, false);
  await installed(THIRD, null);
  await installed(UNKNOWN, OWN_APP, true, "A quiet server");
  assert.deepEqual(await copies.known(OWNER, OWN_BOT), [
    { guild: SECOND, name: NAMES[SECOND], iconUrl: null, ready: true },
    { guild: GUILD, name: NAMES[GUILD], iconUrl: null, ready: true },
    { guild: UNKNOWN, name: "A quiet server", iconUrl: null, ready: true },
  ]);
  assert.equal(ownFake.requests.length, 0);
});

test("choices keep managed order and icons, with readiness and add links for the selected app", async () => {
  await bind(BOT, GUILD);
  await bind(OWN_BOT, THIRD);
  await installed(GUILD, null, false);
  await installed(SECOND);
  await installed(UNKNOWN, OWN_APP);
  const managed = [THIRD, SECOND, GUILD, UNKNOWN].map(id => ({ id, name: NAMES[id] ?? "New place", icon: id === GUILD ? "icon" : null }));
  const shared = await copies.choices(OWNER, BOT, managed);
  assert.deepEqual(shared.map(choice => [choice.guild, choice.name, choice.ready]), managed.map(guild => [guild.id, guild.name, [GUILD, SECOND].includes(guild.id)]));
  assert.equal(shared[2]!.iconUrl, `https://cdn.discordapp.com/icons/${GUILD}/icon.png?size=256`);
  assert.equal(shared[0]!.iconUrl, null);
  assert.equal(shared[1]!.addUrl, undefined);
  assert.equal(new URL(shared[0]!.addUrl!).searchParams.get("permissions"), String(BOT_PERMISSIONS | SHARED_APP_PERMISSIONS));
  const own = await copies.choices(OWNER, OWN_BOT, managed);
  assert.deepEqual(own.map(choice => choice.ready), [true, false, false, true]);
  assert.equal(own[1]!.addUrl, appInstallUrl(OWN_APP, SECOND));
  assert.equal(own[0]!.addUrl, undefined);
  assert.equal(fake.requests.length + ownFake.requests.length, 0);
});

test("copyPermissions gives owners and administrators every permission, otherwise everyone plus their roles in order", () => {
  const copy: ServerCopy = {
    guild: GUILD, server: { id: GUILD, name: "Server", icon: null, owner: OWNER, members: 0, online: 0, boosts: 0, level: 0, systemChannel: null, createdAt: 0 },
    channels: [], botRole: null, ownerRoles: [], readAt: 0,
    roles: [
      { id: GUILD, name: "@everyone", permissions: ["send", "view"] },
      { id: ROLE, name: "Member", permissions: ["kick", "history", "send"] },
      { id: ADMIN, name: "Admin", permissions: ["administrator"] },
    ].map(role => ({ ...role, permissions: role.permissions as ServerCopy["roles"][number]["permissions"], position: 0, color: 0, managed: false, mentionable: false, hoist: false })),
  };
  assert.deepEqual(copyPermissions(copy, [], OWNER), [...COMMAND_PERMISSIONS]);
  assert.deepEqual(copyPermissions(copy, [ADMIN], OTHER), [...COMMAND_PERMISSIONS]);
  assert.deepEqual(copyPermissions(copy, [ROLE, "400000000000000099"], OTHER), ["view", "send", "history", "kick"]);
  assert.deepEqual(copyPermissions(copy, [], OTHER), ["view", "send"]);
  copy.roles[0]!.permissions = ["administrator"];
  assert.deepEqual(copyPermissions(copy, [], OTHER), [...COMMAND_PERMISSIONS]);
});
