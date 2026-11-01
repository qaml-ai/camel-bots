// Voice, boosts and audit log entries (src/discord/server-events.ts, gateway.ts): which bots hear them (their manifest
// asks; added to the server; never the app's own voice), joins, leaves and moves from what the gateway saw, boosts with
// the message's own events, and the host's reads of servers, members, invites and audit logs, channel kinds and the
// creates' pace, against Discord faked at its HTTP boundary.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { BotEvent, BotManifest, MessageEvent } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { avatarUrl, Permissions, type RawMessage } from "../src/discord/api.ts";
import { gatewayHandler } from "../src/discord/gateway.ts";
import { DiscordBotHost, HostError, SendLimiter } from "../src/discord/host.ts";
import { AUDIT_PERMISSIONS, INVITE_PERMISSIONS, botPermissions } from "../src/discord/install.ts";
import { MEMBER_ALLOW, auditEntry } from "../src/discord/manage.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { VoiceStates, routeAppAudit, routeAppBoost, routeAppVoice, routeAudit, routeBoost, routeVoice, type RawVoiceState } from "../src/discord/server-events.ts";
import { FakeRest, snowflake, type RecordedRequest } from "./discord/fakes.ts";

const APP = "500000000000000001";
const APP_USER = "500000000000000009";
const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const BOUND = "200000000000000001";
const LOUNGE = "200000000000000011";
const GAMES = "200000000000000012";
const ANA = "300000000000000001";
const BO = "300000000000000002";
const OWN_APP_USER = "600000000000000009";

const directory = new MemoryBotDirectory();
for (const [id, name] of [["tracker1", "tracker"], ["guard1", "guard"], ["mochi1", "mochi"]] as const) await directory.upsertBot({ id, name });
await directory.bind("tracker1", GUILD, [BOUND]);
await directory.bind("guard1", GUILD, [BOUND]);
await directory.bind("mochi1", GUILD, [BOUND]);
await directory.setManifest("tracker1", { voice: true, boosts: true });
await directory.setManifest("guard1", { audit: true });
// mochi asks for none of them.
await directory.setManifest("mochi1", {});

const ana = { id: ANA, username: "ana", global_name: "Ana", avatar: "a1" };
const state = (channel: string | null, fields: Partial<RawVoiceState> = {}): RawVoiceState => ({
  guild_id: GUILD, channel_id: channel, user_id: ANA, member: { user: ana, nick: "Annie", avatar: "g1" }, ...fields,
});

test("voice: joins, moves and leaves from what the gateway saw; mute and the like aren't changes; unknown before is a join (or a leave without from)", () => {
  const voice = new VoiceStates();
  voice.observe("GUILD_CREATE", { id: GUILD, voice_states: [{ user_id: BO, channel_id: LOUNGE }] });
  assert.deepEqual(pick(voice.observe("VOICE_STATE_UPDATE", state(LOUNGE))), [undefined, LOUNGE], "a join");
  assert.equal(voice.observe("VOICE_STATE_UPDATE", state(LOUNGE, { member: { user: ana, nick: "muted" } })), null, "a mute in the same channel");
  assert.deepEqual(pick(voice.observe("VOICE_STATE_UPDATE", state(GAMES))), [LOUNGE, GAMES], "a move");
  assert.deepEqual(pick(voice.observe("VOICE_STATE_UPDATE", state(null))), [GAMES, null], "a leave");
  // Bo was in voice when the guild came: a leave from where he was.
  assert.deepEqual(pick(voice.observe("VOICE_STATE_UPDATE", state(null, { user_id: BO, member: undefined }))), [LOUNGE, null]);
  // A server it never saw (a resumed session): unknown before.
  assert.deepEqual(pick(voice.observe("VOICE_STATE_UPDATE", state(null, { guild_id: OTHER_GUILD }))), [undefined, null]);
  // The server's left: forgotten.
  voice.observe("VOICE_STATE_UPDATE", state(LOUNGE));
  voice.observe("GUILD_DELETE", { id: GUILD });
  assert.deepEqual(pick(voice.observe("VOICE_STATE_UPDATE", state(GAMES))), [undefined, GAMES]);
  assert.equal(voice.observe("MESSAGE_CREATE", {}), null);
});
const pick = (change: ReturnType<VoiceStates["observe"]>) => change && [change.from, change.to];

test("voice events reach the bots in that server that ask for voice, with who (their server avatar) and where from; never the app itself", async () => {
  const voice = new VoiceStates();
  const join = await routeVoice(directory, APP_USER, voice.observe("VOICE_STATE_UPDATE", state(LOUNGE)));
  assert.deepEqual(join.map((e) => [e.bot, e.action, e.channel, e.from, e.user, e.member]), [
    ["tracker1", "join", LOUNGE, undefined, { id: ANA, bot: false, name: "Annie", avatar: `https://cdn.discordapp.com/guilds/${GUILD}/users/${ANA}/avatars/g1.png?size=256` }, { bot: false }],
  ]);
  const move = await routeVoice(directory, APP_USER, voice.observe("VOICE_STATE_UPDATE", state(GAMES)));
  assert.deepEqual(move.map((e) => [e.action, e.from, e.channel]), [["move", LOUNGE, GAMES]]);
  const leave = await routeVoice(directory, APP_USER, voice.observe("VOICE_STATE_UPDATE", state(null)));
  assert.deepEqual(leave.map((e) => [e.action, e.from, e.channel]), [["leave", GAMES, null]]);
  assert.deepEqual(await routeVoice(directory, APP_USER, voice.observe("VOICE_STATE_UPDATE", state(LOUNGE, { user_id: APP_USER }))), [], "the app's own");
  assert.deepEqual(await routeVoice(directory, APP_USER, voice.observe("VOICE_STATE_UPDATE", state(LOUNGE, { guild_id: OTHER_GUILD }))), [], "no bot there");
});

const boostMessage = (type: number, content = "", fields: Partial<RawMessage> = {}): RawMessage => ({
  id: snowflake(), channel_id: BOUND, guild_id: GUILD, author: ana, member: { nick: null }, content, type, ...fields,
});

test("boosts: Discord's boost messages, with the count and the level reached, to the bots asking for boosts; other messages aren't", async () => {
  const one = await routeBoost(directory, boostMessage(8));
  assert.deepEqual(one.map((e) => [e.bot, e.kind, e.channel, e.user.name, e.user.avatar, e.boost]), [["tracker1", "boost", BOUND, "Ana", avatarUrl(ana), { count: 1 }]]);
  assert.deepEqual((await routeBoost(directory, boostMessage(10, "3")))[0]!.boost, { count: 3, level: 2 });
  assert.deepEqual(await routeBoost(directory, boostMessage(0, "hi")), []);
  assert.deepEqual(await routeBoost(directory, boostMessage(8, "", { guild_id: undefined })), []);
});

const auditRaw = (fields: Record<string, unknown> = {}) => ({
  id: snowflake(), guild_id: GUILD, action_type: 12, user_id: BO, target_id: BOUND, reason: "cleanup",
  changes: [{ key: "name", old_value: "general" }, { key: "permission_overwrites", old_value: [{ id: GUILD, allow: "0", deny: "1024" }] }], ...fields,
});

test("audit entries: who did what to what, Discord's types by name, to the bots asking for audit", async () => {
  const [event, ...rest] = await routeAudit(directory, auditRaw());
  assert.equal(rest.length, 0);
  assert.equal(event!.bot, "guard1");
  assert.deepEqual(event!.user, { id: BO, name: "" });
  assert.deepEqual({ ...event!.entry, id: "x", at: 0 }, {
    id: "x", action: "channelDelete", type: 12, user: BO, target: BOUND, reason: "cleanup", at: 0,
    changes: [{ key: "name", old: "general" }, { key: "permission_overwrites", old: [{ id: GUILD, allow: "0", deny: "1024" }] }],
  });
  assert.deepEqual(auditEntry({ id: "9", action_type: 73, user_id: null, target_id: BOUND, options: { channel_id: BOUND, count: "12" } }), {
    id: "9", action: "messageBulkDelete", type: 73, user: null, target: BOUND, reason: null, at: auditEntry({ id: "9", action_type: 1 }).at, channel: BOUND, count: 12,
  });
  assert.equal(auditEntry({ id: "9", action_type: 145 }).action, "other");
  assert.deepEqual(await routeAudit(directory, auditRaw({ guild_id: OTHER_GUILD })), []);
});

test("the gateway: voice, audit entries and boosts reach the inbox, a boost under its message's key with the message's own events", async () => {
  const chatty = new MemoryBotDirectory();
  await chatty.upsertBot({ id: "tracker1", name: "tracker" });
  await chatty.bind("tracker1", GUILD, [BOUND]);
  await chatty.setManifest("tracker1", { voice: true, boosts: true, audit: true });
  const submitted: Array<[string, string[]]> = [];
  const handle = gatewayHandler({ directory: chatty, self: async () => APP_USER, dispatch: () => {}, inbox: async (key, events: BotEvent[]) => { submitted.push([key, events.map((e) => e.kind)]); } });
  await handle("GUILD_CREATE", { id: GUILD, name: "Cafe", voice_states: [{ user_id: ANA, channel_id: LOUNGE }] });
  await handle("VOICE_STATE_UPDATE", state(LOUNGE), 0, { session: "s1", seq: 7 });
  await handle("VOICE_STATE_UPDATE", state(GAMES), 0, { session: "s1", seq: 8 });
  await handle("GUILD_AUDIT_LOG_ENTRY_CREATE", auditRaw(), 0, { session: "s1", seq: 9 });
  const boost = boostMessage(8, "", { content: "" });
  await handle("MESSAGE_CREATE", boost, 0, { session: "s1", seq: 10 });
  // The first voice state was known from GUILD_CREATE: no change. The boost is a message in the bot's channel too.
  assert.deepEqual(submitted.map(([key, kinds]) => [key.replace(boost.id, "<id>"), kinds]), [
    ["VOICE_STATE_UPDATE:s1:8", ["voice"]],
    ["GUILD_AUDIT_LOG_ENTRY_CREATE:s1:9", ["audit"]],
    ["MESSAGE_CREATE:<id>", ["message", "boost"]],
  ]);
});

test("an own app's bot: its servers' voice, boosts and audit entries, when its manifest asks", async () => {
  const own = new MemoryBotDirectory();
  await own.createBot({ id: "pebble1", name: "pebble", app: "600000000000000001" });
  await own.bind("pebble1", GUILD, [BOUND]);
  const bot = (await own.bot("pebble1"))!;
  const voice = new VoiceStates();
  assert.deepEqual(await routeAppVoice(own, bot, OWN_APP_USER, voice.observe("VOICE_STATE_UPDATE", state(LOUNGE))), [], "no manifest yet");
  await own.setManifest("pebble1", { voice: true, boosts: true, audit: true } satisfies BotManifest);
  assert.deepEqual((await routeAppVoice(own, bot, OWN_APP_USER, voice.observe("VOICE_STATE_UPDATE", state(GAMES)))).map((e) => [e.bot, e.action]), [["pebble1", "move"]]);
  assert.deepEqual(await routeAppVoice(own, bot, OWN_APP_USER, voice.observe("VOICE_STATE_UPDATE", state(LOUNGE, { user_id: OWN_APP_USER }))), []);
  assert.deepEqual((await routeAppBoost(own, bot, boostMessage(9))).map((e) => e.boost), [{ count: 1, level: 1 }]);
  assert.deepEqual((await routeAppAudit(own, bot, auditRaw())).map((e) => e.entry.action), ["channelDelete"]);
  assert.deepEqual(await routeAppAudit(own, bot, auditRaw({ guild_id: OTHER_GUILD })), [], "a server it isn't in");
});

test("audit and invites ask servers for View Audit Log and Manage Server; nothing else does", () => {
  assert.equal(AUDIT_PERMISSIONS, Permissions.VIEW_AUDIT_LOG);
  assert.equal(INVITE_PERMISSIONS, Permissions.MANAGE_GUILD);
  assert.equal(botPermissions({ audit: true }) & Permissions.VIEW_AUDIT_LOG, Permissions.VIEW_AUDIT_LOG);
  assert.equal(botPermissions({ invites: true }) & Permissions.MANAGE_GUILD, Permissions.MANAGE_GUILD);
  assert.equal(botPermissions({ voice: true, boosts: true, members: true } as never) & (Permissions.VIEW_AUDIT_LOG | Permissions.MANAGE_GUILD), 0n);
});

// The host's reads and creates, against a fake Discord.
const fake = await new FakeRest().start();
after(() => fake.stop());
// No test here waits for a timeout. At 300 ms a slow runner timed out an ordinary request to the fake (a CI flake); this
// only catches a request that hangs.
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });
let membersForbidden = false;

beforeEach(() => {
  fake.requests.length = 0;
  membersForbidden = false;
  fake.handler = (req: RecordedRequest) => {
    const path = req.path.split("?")[0]!;
    if (req.method === "GET" && path === "/users/@me") return { body: { id: APP_USER, username: "camel", bot: true } };
    if (path === `/guilds/${GUILD}`) {
      return { body: { id: GUILD, name: "Cafe", icon: "i1", owner_id: BO, premium_tier: 2, premium_subscription_count: 9, approximate_member_count: 120, approximate_presence_count: 30, system_channel_id: BOUND } };
    }
    if (path === `/guilds/${GUILD}/members`) {
      if (membersForbidden) return { status: 403, body: { code: 50001, message: "Missing Access" } };
      return { body: [{ user: ana, nick: "Annie", avatar: null, roles: [], joined_at: "2026-01-02T03:04:05.000Z" }] };
    }
    if (path === `/guilds/${GUILD}/invites`) {
      return { body: [{ code: "cafe", inviter: { id: BO }, channel: { id: BOUND }, uses: 7, max_uses: 0, created_at: "2026-10-01T00:00:00.000Z", expires_at: null }] };
    }
    if (path === `/guilds/${GUILD}/audit-logs`) return { body: { audit_log_entries: [{ id: "800000000000000001", action_type: 22, user_id: BO, target_id: ANA, reason: "raid" }] } };
    if (req.method === "POST" && path === `/guilds/${GUILD}/channels`) return { body: { id: fake.nextId() } };
    if (req.method === "GET" && path === `/guilds/${GUILD}/channels`) return { body: [] };
    return undefined;
  };
});

const messageEvent = (fields: Partial<MessageEvent> = {}): MessageEvent => ({
  kind: "message", bot: "tracker1", guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(),
  message: { id: snowflake(), content: "!setup", mentionsBot: true }, ...fields,
});
const host = (capabilities: Record<string, boolean>, options: { event?: BotEvent; createLimiter?: SendLimiter; deadline?: number } = {}) => new DiscordBotHost({
  rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event: options.event ?? messageEvent(), maxActionsPerEvent: 100, capabilities,
  ...(options.createLimiter ? { createLimiter: options.createLimiter } : {}), ...(options.deadline ? { deadline: options.deadline } : {}),
});
const refused = (pattern: RegExp) => (e: unknown) => e instanceof HostError && pattern.test(e.message);

test("getServer: any of the bot's servers (the event's by default), with Discord's counts; no capability needed", async () => {
  assert.deepEqual(await host({}).getServer(null), {
    id: GUILD, name: "Cafe", icon: `https://cdn.discordapp.com/icons/${GUILD}/i1.png?size=256`, owner: BO, members: 120, online: 30, boosts: 9, level: 2, systemChannel: BOUND,
    createdAt: Number((BigInt(GUILD) >> 22n) + 1420070400000n),
  });
  assert.equal(fake.requests.find((r) => r.path.startsWith(`/guilds/${GUILD}`))!.path, `/guilds/${GUILD}?with_counts=true`);
  await assert.rejects(host({}).getServer(OTHER_GUILD), refused(/reads only servers the bot is added to/));
});

test("listMembers needs members, and says what an app without Server Members can do instead; listInvites needs invites; fetchAuditLog needs audit", async () => {
  await assert.rejects(host({}).listMembers(null, {}), refused(/listMembers needs `members: true`/));
  await assert.rejects(host({}).listInvites(null), refused(/listInvites needs `invites: true`/));
  await assert.rejects(host({}).fetchAuditLog(null, {}), refused(/fetchAuditLog needs `audit: true`/));
  assert.equal(fake.requests.length, 0);

  const [member] = await host({ members: true }).listMembers(GUILD, { limit: 500, after: ANA });
  assert.deepEqual({ ...member!, joinedAt: 0 }, { id: ANA, name: "Annie", avatar: avatarUrl(ana), bot: false, roles: [], joinedAt: 0 });
  assert.equal(fake.requests.at(-1)!.path, `/guilds/${GUILD}/members?limit=500&after=${ANA}`);
  await assert.rejects(host({ members: true }).listMembers(null, { limit: 1001 }), refused(/limit must be 1-1000/));
  membersForbidden = true;
  await assert.rejects(host({ members: true }).listMembers(null, {}), refused(/Server Members intent.*getServer still counts them/));

  assert.deepEqual(await host({ invites: true }).listInvites(null), [{ code: "cafe", inviter: BO, channel: BOUND, uses: 7, maxUses: 0, expiresAt: null, createdAt: Date.parse("2026-10-01T00:00:00.000Z") }]);

  const entries = await host({ audit: true }).fetchAuditLog(GUILD, { action: "ban", user: BO, limit: 5 });
  assert.deepEqual(entries.map((e) => [e.action, e.user, e.target, e.reason]), [["ban", BO, ANA, "raid"]]);
  assert.equal(fake.requests.at(-1)!.path, `/guilds/${GUILD}/audit-logs?limit=5&action_type=22&user_id=${BO}`);
  await assert.rejects(host({ audit: true }).fetchAuditLog(GUILD, { action: "nuke" as never }), refused(/action must be one of/));
});

test("createChannel makes categories and voice channels: their type, who may connect and speak, and a category isn't put in one", async () => {
  const h = host({ channels: true });
  const category = await h.createChannel({ name: "Voice Rooms", type: "category" });
  await h.createChannel({ name: "Chill Zone", type: "voice", category: undefined, members: [BO] });
  const posts = fake.requests.filter((r) => r.method === "POST");
  assert.deepEqual(posts.map((r) => [r.body.name, r.body.type]), [["Voice Rooms", 4], ["Chill Zone", 2]]);
  const bo = posts[1]!.body.permission_overwrites.find((o: { id: string }) => o.id === BO);
  assert.equal(BigInt(bo.allow), MEMBER_ALLOW | Permissions.CONNECT | Permissions.SPEAK);
  assert.ok(category.id);
  await assert.rejects(h.createChannel({ name: "x", type: "category", category: BOUND }), refused(/a category can't be in a category/));
  await assert.rejects(h.createChannel({ name: "x", type: "voice", topic: "hi" }), refused(/a voice channel has no topic/));
  await assert.rejects(h.createChannel({ name: "x", type: "dm" as never }), refused(/type must be one of text, voice, category/));
});

test("creates past the bot's pace wait for room while the event has time, and say how to go on when it hasn't", async () => {
  const pace = () => new SendLimiter({ limit: 2, windowMs: 300, what: "threads, channels and roles", more: " (go on from an alarm)" });
  const started = Date.now();
  const patient = host({ channels: true }, { createLimiter: pace(), deadline: Date.now() + 30_000 });
  for (const name of ["a", "b", "c"]) await patient.createChannel({ name });
  assert.ok(Date.now() - started >= 250, "the third waited for room");
  assert.equal(fake.requests.filter((r) => r.method === "POST").length, 3);
  // No time left in the event: refused at once, saying how to go on.
  const hurried = host({ channels: true }, { createLimiter: pace(), deadline: Date.now() + 2_000 });
  await hurried.createChannel({ name: "d" });
  await hurried.createChannel({ name: "e" });
  await assert.rejects(hurried.createChannel({ name: "f" }), refused(/slow down: a bot can make 2 threads, channels and roles per 0.3 s \(go on from an alarm\)/));
});
