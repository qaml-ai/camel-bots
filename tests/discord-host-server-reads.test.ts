// The host's reads of a server's channels and of permissions (src/discord/host.ts listChannels, memberPermissions,
// listRoles' permissions), against Discord faked at its HTTP boundary.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { BotEvent, MessageEvent } from "../src/types.ts";
import { COMMAND_PERMISSIONS } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { CHANNEL_OBFUSCATED, Permissions } from "../src/discord/api.ts";
import { DiscordBotHost, HostError, SendLimiter, type DiscordHostOptions } from "../src/discord/host.ts";
import { leaveGuild } from "../src/discord/admin.ts";
import { DiscordRest } from "../src/discord/rest.ts";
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
    if (req.method !== "GET") return undefined;
    if (path === "/users/@me") return { body: { id: APP_USER, username: "camel", bot: true } };
    if (path === `/guilds/${GUILD}`) return { body: { id: GUILD, name: "Cafe", owner_id: BO } };
    if (path === `/guilds/${GUILD}/channels`) return { body: CHANNELS };
    if (path === `/guilds/${GUILD}/roles`) return rolesFail ? { status: 500, body: {} } : { body: ROLES };
    const member = path.match(/^\/guilds\/\d+\/members\/(\d+)$/);
    if (member) {
      const roles = MEMBERS[member[1]!];
      return roles ? { body: { user: { id: member[1], username: "x" }, roles } } : { status: 404, body: { code: 10007, message: "Unknown Member" } };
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
const refused = (pattern: RegExp) => (e: unknown) => e instanceof HostError && pattern.test(e.message);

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
