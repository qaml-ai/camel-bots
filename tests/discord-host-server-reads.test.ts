// The host's reads of a server's channels and of permissions (src/discord/host.ts listChannels, memberPermissions,
// listRoles' permissions), leaving a server and moving members in voice, against Discord faked at its HTTP boundary.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { BotEvent, MessageEvent } from "../src/types.ts";
import { COMMAND_PERMISSIONS } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { CHANNEL_OBFUSCATED, Permissions } from "../src/discord/api.ts";
import { DiscordBotHost, HostError, SendLimiter, type DiscordHostOptions } from "../src/discord/host.ts";
import { leaveGuild } from "../src/discord/admin.ts";
import { BOT_PERMISSIONS, botPermissions, permissionNames } from "../src/discord/install.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { pageEvent } from "../src/app/page-calls.ts";
import { FakeRest, snowflake, type RecordedRequest } from "./discord/fakes.ts";

const APP = "500000000000000001";
const APP_USER = "500000000000000009";
const APP_ROLE = "400000000000000009";
const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const BOUND = "200000000000000001";
const ANA = "300000000000000001";
const BO = "300000000000000002";
const CY = "300000000000000003";
const MODS = "400000000000000001";
const ADMINS = "400000000000000002";

// Channels: two categories, a voice channel, a staff channel the app may see, a secret one it may not, and one Discord
// sent obfuscated.
const INFO = "200000000000000010", TALK = "200000000000000020", RULES = "200000000000000011", VOICE = "200000000000000021", STAFF = "200000000000000022";
const SECRET = "200000000000000023", HIDDEN = "200000000000000024", THREAD = "200000000000000030";
const deny = (id: string, bits: bigint, type = 0) => ({ id, type, allow: "0", deny: String(bits) });
const allow = (id: string, bits: bigint, type = 0) => ({ id, type, allow: String(bits), deny: "0" });
const CHANNELS = [
  { id: VOICE, type: 2, name: "Lounge", parent_id: TALK, position: 0 },
  { id: TALK, type: 4, name: "Talk", position: 1 },
  { id: STAFF, type: 0, name: "staff", parent_id: TALK, position: 2, permission_overwrites: [deny(GUILD, Permissions.VIEW_CHANNEL), allow(APP_ROLE, Permissions.VIEW_CHANNEL)] },
  { id: BOUND, type: 0, name: "general", parent_id: TALK, position: 1, topic: "hi", rate_limit_per_user: 5, permission_overwrites: [deny(GUILD, Permissions.SEND_MESSAGES)] },
  { id: SECRET, type: 0, name: "secret", parent_id: TALK, position: 3, permission_overwrites: [deny(GUILD, Permissions.VIEW_CHANNEL), allow(MODS, Permissions.VIEW_CHANNEL)] },
  { id: HIDDEN, type: 0, name: "___hidden___", flags: CHANNEL_OBFUSCATED, position: 4 },
  { id: INFO, type: 4, name: "Info", position: 0 },
  { id: RULES, type: 5, name: "rules", parent_id: INFO, position: 0 },
  { id: "200000000000000040", type: 0, name: "lobby", position: 0 },
];
const ROLES = [
  { id: GUILD, name: "@everyone", position: 0, permissions: String(Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.READ_MESSAGE_HISTORY) },
  { id: MODS, name: "Mods", position: 1, permissions: String(Permissions.KICK_MEMBERS | Permissions.BAN_MEMBERS | Permissions.MODERATE_MEMBERS) },
  { id: ADMINS, name: "Admins", position: 2, permissions: String(Permissions.ADMINISTRATOR) },
  { id: APP_ROLE, name: "camel", position: 3, managed: true, permissions: String(Permissions.MANAGE_ROLES) },
];
const MEMBERS: Record<string, string[]> = { [ANA]: [MODS], [CY]: [ADMINS], [BO]: [], [APP_USER]: [APP_ROLE] };
/** Members' timeouts, as Discord's member object carries them (communication_disabled_until). */
const TIMEOUTS: Record<string, string> = {};

const directory = new MemoryBotDirectory();
await directory.upsertBot({ id: "guard1", name: "guard" });
await directory.bind("guard1", GUILD, [BOUND]);

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });
let rolesFail = false;

beforeEach(() => {
  fake.requests.length = 0;
  rolesFail = false;
  fake.handler = (req: RecordedRequest) => {
    const path = req.path.split("?")[0]!;
    if (req.method === "PATCH" && path === `/guilds/${GUILD}/members/${CY}`) return { status: 400, body: { code: 40032, message: "Target user is not connected to voice." } };
    if (req.method !== "GET") return undefined;
    if (path === "/users/@me") return { body: { id: APP_USER, username: "camel", bot: true } };
    if (path === `/guilds/${GUILD}`) return { body: { id: GUILD, name: "Cafe", owner_id: BO } };
    if (path === `/guilds/${GUILD}/channels`) return { body: CHANNELS };
    if (path === `/guilds/${GUILD}/roles`) return rolesFail ? { status: 500, body: {} } : { body: ROLES };
    const role = path.match(new RegExp(`^/guilds/${GUILD}/roles/(\\d+)$`));
    if (role) {
      const found = ROLES.find(r => r.id === role[1]);
      return rolesFail ? { status: 500, body: {} } : found
        ? { body: { ...found, mentionable: found.id === MODS } }
        : { status: 404, body: { code: 10011, message: "Unknown Role" } };
    }
    const member = path.match(/^\/guilds\/\d+\/members\/(\d+)$/);
    if (member) {
      const roles = MEMBERS[member[1]!];
      const until = TIMEOUTS[member[1]!];
      return roles ? { body: { user: { id: member[1], username: "x" }, roles, ...(until ? { communication_disabled_until: until } : {}) } } : { status: 404, body: { code: 10007, message: "Unknown Member" } };
    }
    const channel = path.match(/^\/channels\/(\d+)$/);
    if (channel) {
      if (channel[1] === THREAD) return { body: { id: THREAD, type: 11, guild_id: GUILD, parent_id: SECRET } };
      const found = CHANNELS.find((c) => c.id === channel[1]);
      return found ? { body: { ...found, guild_id: GUILD } } : { body: { id: channel[1], type: 0, guild_id: OTHER_GUILD } };
    }
    return undefined;
  };
});

const messageEvent = (): MessageEvent => ({
  kind: "message", bot: "guard1", guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(),
  message: { id: snowflake(), content: "!check", mentionsBot: true },
});
const host = (capabilities: Record<string, boolean>, event: BotEvent = messageEvent(), options: Partial<DiscordHostOptions> = {}) => new DiscordBotHost({
  rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event, maxActionsPerEvent: 100, capabilities, ...options,
});

test("botRole requires roles or moderation and returns only the app's highest role", async () => {
  await assert.rejects(host({}).botRole(), /botRole needs `roles: true` or `moderation: true`/);
  assert.equal(fake.requests.length, 0);
  assert.deepEqual(await host({ roles: true }).botRole(), { id: APP_ROLE, name: "camel", position: 3 });
  assert.deepEqual(await host({ moderation: true }).botRole(GUILD), { id: APP_ROLE, name: "camel", position: 3 });
  await assert.rejects(host({ roles: true }).botRole(OTHER_GUILD), /only servers the bot is added to/);
  await assert.rejects(host({ roles: true }, messageEvent(), { maxActionsPerEvent: 0 }).botRole(), /actions/);
});

test("botRole is null when the app has only everyone, and uses the app user's member", async () => {
  const previous = MEMBERS[APP_USER]!;
  try {
    MEMBERS[APP_USER] = [MODS, APP_ROLE];
    assert.deepEqual(await host({ roles: true }).botRole(), { id: APP_ROLE, name: "camel", position: 3 });
    MEMBERS[APP_USER] = [MODS];
    assert.deepEqual(await host({ roles: true }).botRole(), { id: MODS, name: "Mods", position: 1 });
    for (const roles of [[], [GUILD]]) {
      MEMBERS[APP_USER] = roles;
      assert.equal(await host({ moderation: true }).botRole(), null);
    }
    assert.ok(fake.find("GET", `/guilds/${GUILD}/members/${APP_USER}`).length > 0);
  } finally { MEMBERS[APP_USER] = previous; }
});
const refused = (pattern: RegExp) => (e: unknown) => e instanceof HostError && pattern.test(e.message);

test("getRole reads public details with no capability, defaults the guild and returns null only for an absent role; managed is Discord's", async () => {
  const h = host({});
  assert.deepEqual(await h.getRole(GUILD, MODS), { id: MODS, name: "Mods", mentionable: true, managed: false });
  assert.deepEqual(await h.getRole(undefined, ADMINS), { id: ADMINS, name: "Admins", mentionable: false, managed: false });
  assert.equal(await h.getRole(GUILD, "400000000000000099"), null);
  // A bot's or an integration's own role: Discord marks it managed.
  assert.deepEqual(await h.getRole(GUILD, APP_ROLE), { id: APP_ROLE, name: "camel", mentionable: false, managed: true });
  assert.deepEqual(fake.find("GET", /\/roles\//).map(r => r.path), [
    `/guilds/${GUILD}/roles/${MODS}`, `/guilds/${GUILD}/roles/${ADMINS}`, `/guilds/${GUILD}/roles/400000000000000099`, `/guilds/${GUILD}/roles/${APP_ROLE}`,
  ]);
  assert.equal(fake.find("GET", `/guilds/${GUILD}/roles`).length, 0, "one single-role request per lookup");
  assert.deepEqual(await host({}, { ...messageEvent(), guild: null }).getRole(undefined, MODS), { id: MODS, name: "Mods", mentionable: true, managed: false });
  rolesFail = true;
  await assert.rejects(h.getRole(GUILD, MODS), /500/);
});

test("getRole validates ids, stays in the bot's servers and counts against the event's action budget", async () => {
  const h = host({});
  await assert.rejects(h.getRole("bad", MODS), refused(/guild must be a Discord id/));
  await assert.rejects(h.getRole(GUILD, "bad"), refused(/role must be a Discord id/));
  await assert.rejects(h.getRole(OTHER_GUILD, MODS), refused(/getRole reads only servers the bot is added to/));
  assert.equal(fake.requests.length, 0);
  const limited = host({}, messageEvent(), { maxActionsPerEvent: 1 });
  await limited.getRole(GUILD, MODS);
  await assert.rejects(limited.getRole(GUILD, MODS), /limit|actions/i);
  assert.equal(fake.find("GET", /\/roles\//).length, 1);
});

test("listChannels: the server's channels and categories its app can view, in Discord's order, with their overwrites; needs nothing", async () => {
  const listed = await host({}).listChannels(null);
  assert.deepEqual(listed.map((c) => [c.name, c.type, c.category]), [
    ["lobby", "text", null],
    ["Info", "category", null], ["rules", "announcement", INFO],
    // Text before voice under a category; the secret channel (the app's roles can't view it) and the obfuscated one left out.
    ["Talk", "category", null], ["general", "text", TALK], ["staff", "text", TALK], ["Lounge", "voice", TALK],
  ]);
  const general = listed.find((c) => c.id === BOUND)!;
  assert.deepEqual([general.guild, general.topic, general.slowmode, general.overwrites], [GUILD, "hi", 5, [{ role: GUILD, allow: [], deny: ["send"] }]]);
  await assert.rejects(host({}).listChannels(OTHER_GUILD), refused(/reads only servers the bot is added to/));
  // Its roles unreadable: every channel that hides from anyone is left out, rather than shown by mistake.
  rolesFail = true;
  assert.deepEqual((await host({}).listChannels(GUILD)).map((c) => c.name), ["lobby", "Info", "rules", "Talk", "general", "Lounge"]);
});

test("listRoles says what each role allows, by name; Administrator is `administrator`", async () => {
  const roles = await host({ roles: true }).listRoles(GUILD);
  assert.deepEqual(roles.map((r) => [r.name, r.permissions]), [
    ["camel", ["manageRoles"]], ["Admins", ["administrator"]], ["Mods", ["kick", "ban", "timeout"]], ["@everyone", ["view", "send", "history"]],
  ]);
});

test("memberPermissions: from the member's roles, in a channel with its overwrites; all for the owner and Administrators; null for a non-member", async () => {
  await assert.rejects(host({}).memberPermissions(GUILD, ANA, null), refused(/memberPermissions needs `roles: true` or `moderation: true`/));
  const h = host({ moderation: true });
  assert.deepEqual(await h.memberPermissions(GUILD, ANA, null), ["view", "send", "history", "kick", "ban", "timeout"]);
  assert.deepEqual(await h.memberPermissions(GUILD, BO, null), [...COMMAND_PERMISSIONS], "the server's owner");
  assert.deepEqual(await h.memberPermissions(GUILD, CY, null), [...COMMAND_PERMISSIONS], "an Administrator");
  assert.equal(await h.memberPermissions(GUILD, "300000000000000404", null), null);
  // In a channel: @everyone may not send in #general; only Mods see #secret, and a thread there has its permissions.
  assert.deepEqual(await h.memberPermissions(GUILD, ANA, BOUND), ["view", "history", "kick", "ban", "timeout"]);
  assert.deepEqual(await h.memberPermissions(GUILD, ANA, SECRET), ["view", "send", "history", "kick", "ban", "timeout"]);
  assert.deepEqual(await h.memberPermissions(GUILD, APP_USER, SECRET), [], "can't view it: nothing there");
  assert.deepEqual(await h.memberPermissions(GUILD, APP_USER, THREAD), []);
  await assert.rejects(h.memberPermissions(GUILD, ANA, "200000000000000099"), refused(/takes a channel of that server/));
  await assert.rejects(h.memberPermissions(OTHER_GUILD, ANA, null), refused(/only in servers it is added to/));
});

test("memberPermissions: a timed-out member keeps only View Channel and Read Message History, in the server and in a channel, from the same reads; an ended timeout takes nothing; the owner and Administrators keep every one", async () => {
  const DEE = "300000000000000004", EVE = "300000000000000005";
  const ahead = new Date(Date.now() + 3_600_000).toISOString();
  Object.assign(MEMBERS, { [DEE]: [MODS], [EVE]: [MODS] });
  Object.assign(TIMEOUTS, { [DEE]: ahead, [EVE]: new Date(Date.now() - 60_000).toISOString(), [BO]: ahead, [CY]: ahead });
  try {
    const h = host({ moderation: true });
    fake.requests.length = 0;
    assert.deepEqual(await h.memberPermissions(GUILD, ANA, null), ["view", "send", "history", "kick", "ban", "timeout"]);
    const reads = fake.requests.length;
    fake.requests.length = 0;
    assert.deepEqual(await h.memberPermissions(GUILD, DEE, null), ["view", "history"], "Mods' kick, ban and timeout are gone while it lasts");
    assert.equal(fake.requests.length, 3, "a command's event keeps no reads: the member, server and roles are read again, and the member read carries the timeout");
    assert.deepEqual(await h.memberPermissions(GUILD, DEE, SECRET), ["view", "history"], "a channel Mods may view");
    assert.deepEqual(await h.memberPermissions(GUILD, DEE, STAFF), [], "a channel they can't view: still none");
    assert.deepEqual(await h.memberPermissions(GUILD, EVE, null), ["view", "send", "history", "kick", "ban", "timeout"], "an ended timeout");
    assert.deepEqual(await h.memberPermissions(GUILD, BO, null), [...COMMAND_PERMISSIONS], "the server's owner");
    assert.deepEqual(await h.memberPermissions(GUILD, CY, null), [...COMMAND_PERMISSIONS], "an Administrator");
  } finally {
    for (const id of [DEE, EVE]) delete MEMBERS[id];
    for (const id of [DEE, EVE, BO, CY]) delete TIMEOUTS[id];
  }
});

test("memberPermissions in a page call: its own caller in its own server with no flag, and past a public link's consent; anyone else, another server or another event as before", async () => {
  const page = (user: string, guild = GUILD) => pageEvent(
    { bot: "guard1", op: "method", name: "probe_go", args: {}, callId: "host-page-call-1" },
    { user: { id: user, name: "Ana" }, rights: "member", guild: { id: guild, name: "Cafe" }, surface: "web", preview: false },
  );
  // The caller: Discord's answer as with the flag, from the same reads.
  fake.requests.length = 0;
  assert.deepEqual(await host({}, page(ANA)).memberPermissions(GUILD, ANA, null), ["view", "send", "history", "kick", "ban", "timeout"]);
  assert.deepEqual(fake.requests.map(r => r.path).sort(), [`/guilds/${GUILD}`, `/guilds/${GUILD}/members/${ANA}`, `/guilds/${GUILD}/roles`]);
  assert.deepEqual(await host({}, page(ANA)).memberPermissions(GUILD, ANA, SECRET), ["view", "send", "history", "kick", "ban", "timeout"], "in one of the server's channels");
  assert.deepEqual(await host({}, page(BO)).memberPermissions(GUILD, BO, null), [...COMMAND_PERMISSIONS], "the server's owner");
  assert.equal(await host({}, page("300000000000000404")).memberPermissions(GUILD, "300000000000000404", null), null, "not in the server");
  // Anyone the bot's code names but the caller, the caller in another server, and any event but a page call: the flag, as before.
  const flag = refused(/memberPermissions needs `roles: true` or `moderation: true`/);
  fake.requests.length = 0;
  await assert.rejects(host({}, page(ANA)).memberPermissions(GUILD, BO, null), flag);
  await assert.rejects(host({}, page(ANA)).memberPermissions(OTHER_GUILD, ANA, null), flag);
  await assert.rejects(host({}, page(ANA, OTHER_GUILD)).memberPermissions(GUILD, ANA, null), flag, "a page call for another server");
  await assert.rejects(host({}).memberPermissions(GUILD, ANA, null), flag, "a message from the same person");
  assert.equal(fake.requests.length, 0, "refused before Discord is asked");

  // A server reached by a public link that allowed neither roles nor moderation: the caller's own read passes; anyone
  // else's is refused with the consent's words, as before, even with the flag.
  const consent = { name: "guard", url: null, servers: new Map([[GUILD, 0n]]), capabilities: new Map([[GUILD, new Set<string>()]]) };
  assert.deepEqual(await host({}, page(ANA), { publicConsent: consent }).memberPermissions(GUILD, ANA, null), ["view", "send", "history", "kick", "ban", "timeout"]);
  await assert.rejects(host({ moderation: true }, page(ANA), { publicConsent: consent }).memberPermissions(GUILD, BO, null), refused(/This server hasn't allowed guard to ban, kick and time out members/));
  await assert.rejects(host({ moderation: true }, messageEvent(), { publicConsent: consent }).memberPermissions(GUILD, ANA, null), refused(/This server hasn't allowed guard/));
});

test("memberPermissions, the caller's own read in a page call with a channel: the call's own channel as with none; any other channel still passes a public link's consent, with no flag needed", async () => {
  const page = (channel: string | null = null) => pageEvent(
    { bot: "guard1", op: "data", name: "probe_list", args: {}, callId: "host-page-call-2" },
    { user: { id: ANA, name: "Ana" }, rights: "member", guild: { id: GUILD, name: "Cafe" }, surface: channel ? "activity" : "web", channel, instance: channel ? "activity-1" : null, preview: false },
  );
  const allowedNone = { name: "guard", url: null, servers: new Map([[GUILD, 0n]]), capabilities: new Map([[GUILD, new Set<string>()]]) };
  const asAna = ["view", "send", "history", "kick", "ban", "timeout"];
  // A server reached by a public link that allowed neither: none, or the Activity's own channel, as an interaction gives.
  assert.deepEqual(await host({}, page(), { publicConsent: allowedNone }).memberPermissions(GUILD, ANA, null), asAna);
  // (#general denies @everyone Send Messages.)
  assert.deepEqual(await host({}, page(BOUND), { publicConsent: allowedNone }).memberPermissions(GUILD, ANA, BOUND), asAna.filter(name => name !== "send"), "the call's own channel");
  // Another channel: refused there, before Discord is asked, with or without a flag.
  fake.requests.length = 0;
  await assert.rejects(host({}, page(), { publicConsent: allowedNone }).memberPermissions(GUILD, ANA, SECRET), refused(/This server hasn't allowed guard/));
  await assert.rejects(host({}, page(BOUND), { publicConsent: allowedNone }).memberPermissions(GUILD, ANA, SECRET), refused(/This server hasn't allowed guard/), "a channel but the Activity's");
  await assert.rejects(host({ moderation: true }, page(), { publicConsent: allowedNone }).memberPermissions(GUILD, ANA, SECRET), refused(/This server hasn't allowed guard to ban, kick and time out members/));
  assert.equal(fake.requests.length, 0, "refused before Discord is asked");
  // Where the server allowed moderation, or in a server of the owner's own: it passes, and no flag is needed.
  const allowedModeration = { ...allowedNone, capabilities: new Map([[GUILD, new Set(["moderation"])]]) };
  assert.ok((await host({ moderation: true }, page(), { publicConsent: allowedModeration }).memberPermissions(GUILD, ANA, SECRET))?.includes("view"));
  assert.ok((await host({}, page()).memberPermissions(GUILD, ANA, SECRET))?.includes("view"), "no public link");
});

test("leaveServer: one of the bot's servers, through the node's leave (its app leaves, or the bot alone is removed); left false where it isn't", async () => {
  const left: string[][] = [];
  const logs: string[] = [];
  const h = host({}, messageEvent(), { leave: async (bot, guild) => { left.push([bot, guild]); }, log: message => logs.push(message) });
  assert.deepEqual(await h.leaveServer(GUILD), { left: true });
  assert.deepEqual(await h.leaveServer(OTHER_GUILD), { left: false }, "not its server: nothing asked");
  assert.deepEqual(left, [["guard1", GUILD]]);
  assert.match(logs[0]!, /left server 100000000000000001 \(removed from it; the camel app stays/);
  await assert.rejects(host({}).leaveServer(GUILD), refused(/isn't available/));
  await assert.rejects(h.leaveServer("nope"), refused(/guild must be a Discord id/));
});

test("leaveGuild: an own app leaves the server on Discord; on the shared app only the bot is unbound and its commands there synced", async () => {
  const d = new MemoryBotDirectory();
  await d.upsertBot({ id: "own1", name: "own" });
  await d.setApp("own1", APP);
  await d.upsertBot({ id: "shared1", name: "shared" });
  for (const bot of ["own1", "shared1"]) await d.bind(bot, GUILD, [BOUND]);
  const synced: string[][] = [];
  const admin = {
    directory: d,
    registrar: { syncGuild: async (guild: string, bot: string) => { synced.push([guild, bot]); return { created: [], updated: [], deleted: [], errors: [] }; } } as never,
    apps: { client: async () => ({ rest }) } as never,
  };
  await leaveGuild(admin, "own1", GUILD);
  assert.deepEqual(fake.requests.map(r => [r.method, r.path]), [["DELETE", `/users/@me/guilds/${GUILD}`]]);
  assert.deepEqual(await d.botGuilds("own1"), []);
  // Gone already is as good.
  fake.handler = () => ({ status: 404, body: { code: 10004, message: "Unknown Guild" } });
  await leaveGuild(admin, "own1", GUILD);
  fake.requests.length = 0;
  await leaveGuild(admin, "shared1", GUILD);
  assert.deepEqual(fake.requests, [], "camelBot never leaves");
  assert.deepEqual([await d.botGuilds("shared1"), synced], [[], [[GUILD, "shared1"]]]);
});

test("moveMember: needs moveMembers; moves a member to a voice channel of the server, or disconnects them; refused elsewhere", async () => {
  await assert.rejects(host({ moderation: true }).moveMember(GUILD, ANA, VOICE, {}), refused(/moveMember needs `moveMembers: true`/));
  const logs: string[] = [];
  const h = host({ moveMembers: true }, messageEvent(), { log: message => logs.push(message) });
  await h.moveMember(GUILD, ANA, VOICE, { reason: "afk" });
  await h.moveMember(GUILD, ANA, null, {});
  const patches = fake.requests.filter(r => r.method === "PATCH");
  assert.deepEqual(patches.map(r => [r.path, r.body]), [[`/guilds/${GUILD}/members/${ANA}`, { channel_id: VOICE }], [`/guilds/${GUILD}/members/${ANA}`, { channel_id: null }]]);
  assert.match(String(patches[0]!.headers["x-audit-log-reason"]), /afk/);
  assert.deepEqual(logs, [`moved user ${ANA} to voice channel ${VOICE} in server ${GUILD} (reason: afk)`, `disconnected user ${ANA} from voice in server ${GUILD}`]);
  // Someone out of voice: a disconnect is as good; a move throws.
  await h.moveMember(GUILD, CY, null, {});
  await assert.rejects(h.moveMember(GUILD, CY, VOICE, {}), refused(/isn't in a voice channel/));
  await assert.rejects(h.moveMember(GUILD, ANA, STAFF, {}), refused(/takes a voice or stage channel of that server/));
  await assert.rejects(h.moveMember(GUILD, ANA, "200000000000000099", {}), refused(/takes a voice or stage channel of that server/));
  await assert.rejects(h.moveMember(GUILD, APP_USER, null, {}), refused(/can't disconnect its own app/));
  await assert.rejects(h.moveMember(OTHER_GUILD, ANA, null, {}), refused(/only in servers it is added to/));
});

test("moveMembers asks its servers for Move Members and Connect", () => {
  assert.equal(botPermissions({ moveMembers: true }), BOT_PERMISSIONS | Permissions.MOVE_MEMBERS | Permissions.CONNECT);
  assert.deepEqual(permissionNames(botPermissions({ moveMembers: true }) & ~BOT_PERMISSIONS), ["Connect", "Move Members"]);
});

test("moves and disconnects count toward the moderation breaker (its voice kind): past the limit they stop, and bans with them", async () => {
  await directory.upsertBot({ id: "mover1", name: "mover" });
  await directory.bind("mover1", GUILD, [BOUND]);
  const event = { ...messageEvent(), bot: "mover1" };
  const breaker = { windowMin: 10, cooloffMin: 30, max: { members: 20, channels: 5, roles: 5, expressions: 10, events: 5, messages: 500, joins: 50, voice: 2, ranks: 60, erlc: 20 } };
  const h = () => host({ moveMembers: true, moderation: true }, { ...event, message: { ...event.message, id: snowflake() } }, { breaker });
  await h().moveMember(GUILD, ANA, VOICE, {});
  await h().moveMember(GUILD, ANA, null, {});
  const stopped = refused(/stopped this bot's .*moving and disconnecting members in voice, Roblox rank changes and ER:LC bans, kicks and unbans for 30 more min .*: more than 2 members moved or disconnected in voice in 10 minutes/);
  await assert.rejects(h().moveMember(GUILD, BO, null, {}), stopped);
  await assert.rejects(h().ban(GUILD, BO, {}), stopped);
  assert.equal(fake.requests.filter(r => r.method === "PATCH" || r.method === "PUT").length, 2);
});

test("memberPermissions in a page call reads the member, the server and the roles once per event, however many channels it asks about", async () => {
  const page = (user: string) => pageEvent(
    { bot: "guard1", op: "data", name: "probe_list", args: {}, callId: "host-page-call-cache" },
    { user: { id: user, name: "Ana" }, rights: "member", guild: { id: GUILD, name: "Cafe" }, surface: "web", preview: false },
  );
  const gets = (pattern: RegExp) => fake.requests.filter(r => r.method === "GET" && pattern.test(r.path.split("?")[0]!)).length;
  const channels = [BOUND, STAFF, SECRET, RULES, VOICE, "200000000000000040"];
  const fresh = () => host({}, page(ANA));

  // One event, one caller, every channel: 1 member, 1 server and 1 roles read, and no more than one read per channel.
  fake.requests.length = 0;
  const one = fresh();
  const answers = [];
  for (const channel of channels) answers.push(await one.memberPermissions(GUILD, ANA, channel));
  assert.equal(gets(/^\/guilds\/\d+\/members\/\d+$/), 1);
  assert.equal(gets(/^\/guilds\/\d+$/), 1);
  assert.equal(gets(/^\/guilds\/\d+\/roles$/), 1);
  assert.ok(gets(/^\/channels\/\d+$/) <= channels.length);
  // The answers are the ones fresh hosts give, one channel at a time.
  for (const [index, channel] of channels.entries()) assert.deepEqual(answers[index], await fresh().memberPermissions(GUILD, ANA, channel), channel);

  // A timed-out caller keeps only View Channel and Read Message History on every call that reuses the member read.
  TIMEOUTS[ANA] = new Date(Date.now() + 3_600_000).toISOString();
  try {
    const timed = fresh();
    for (const channel of [null, BOUND, RULES, VOICE]) {
      assert.deepEqual(await timed.memberPermissions(GUILD, ANA, channel), ["view", "history"], String(channel));
    }
  } finally { delete TIMEOUTS[ANA]; }

  // Two events each read afresh.
  fake.requests.length = 0;
  await fresh().memberPermissions(GUILD, ANA, null);
  await fresh().memberPermissions(GUILD, ANA, null);
  assert.equal(gets(/^\/guilds\/\d+\/members\/\d+$/), 2);
  assert.equal(gets(/^\/guilds\/\d+\/roles$/), 2);

  // A different user in the same event is read separately (the moderation flag allows asking about someone else).
  const both = host({ moderation: true }, page(ANA));
  fake.requests.length = 0;
  await both.memberPermissions(GUILD, ANA, null);
  await both.memberPermissions(GUILD, BO, null);
  assert.equal(gets(/^\/guilds\/\d+\/members\/\d+$/), 2, "each user once");
  assert.equal(gets(/^\/guilds\/\d+\/roles$/), 1);
});

test("memberPermissions keeps its reads only in a page call, and every write that changes a member or a role forgets them", async () => {
  const page = () => pageEvent(
    { bot: "guard1", op: "method", name: "probe_go", args: {}, callId: "host-page-call-writes" },
    { user: { id: ANA, name: "Ana" }, rights: "member", guild: { id: GUILD, name: "Cafe" }, surface: "web", preview: false },
  );
  const gets = (pattern: RegExp) => fake.requests.filter(r => r.method === "GET" && pattern.test(r.path.split("?")[0]!)).length;
  const MEMBER_READ = /^\/guilds\/\d+\/members\/\d+$/, ROLES_READ = /^\/guilds\/\d+\/roles$/;

  // A normal event keeps nothing: each read asks Discord again.
  fake.requests.length = 0;
  const normal = host({ moderation: true });
  await normal.memberPermissions(GUILD, ANA, null);
  await normal.memberPermissions(GUILD, ANA, null);
  assert.equal(gets(MEMBER_READ), 2);
  assert.equal(gets(ROLES_READ), 2);

  // A page call keeps them until a write: a timeout, then a read in the same call, sees the timeout.
  const base = fake.handler!;
  fake.handler = (req: RecordedRequest) => {
    if (req.method === "PATCH" && req.path === `/guilds/${GUILD}/members/${ANA}`) { TIMEOUTS[ANA] = (req.body as { communication_disabled_until: string }).communication_disabled_until; return { body: {} }; }
    return base(req);
  };
  try {
    fake.requests.length = 0;
    const h = host({ moderation: true }, page());
    assert.deepEqual(await h.memberPermissions(GUILD, ANA, null), ["view", "send", "history", "kick", "ban", "timeout"]);
    await h.memberPermissions(GUILD, ANA, null);
    assert.equal(gets(MEMBER_READ), 1, "kept without a write");
    await h.timeout(GUILD, ANA, new Date(Date.now() + 3_600_000).toISOString(), {});
    assert.deepEqual(await h.memberPermissions(GUILD, ANA, null), ["view", "history"], "sees the timeout");
    assert.equal(gets(MEMBER_READ), 2);
    // Roles: giving one forgets the member read too.
    const roles = host({ moderation: true, roles: true }, page());
    await roles.memberPermissions(GUILD, ANA, null);
    const before = gets(MEMBER_READ);
    await roles.addRole(GUILD, ANA, ADMINS, {});
    await roles.memberPermissions(GUILD, ANA, null);
    assert.equal(gets(MEMBER_READ), before + 1, "a changed member is read again");
  } finally { delete TIMEOUTS[ANA]; }
});
