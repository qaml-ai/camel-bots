// A page call opened by anyone but the bot's owner (`call.rights` "manager" or "member") reaches Discord only in its
// own server, `call.guild.id` (src/discord/host.ts `#pageScoped`, docs/design/pages.md): no other server, and no
// channel, thread, message, role, emoji, sticker, scheduled event or DM outside it, whatever ids its args hold, on a
// shared-app bot and an own-app bot alike. A channel is checked against our directory, else the server's own listing
// of its channels and open threads (channel-lookups.ts `serverChannelIds`), else the gateway's threads, else one read
// of it by id (a page lookup: one of the event's actions, and only while the bot's window is under half full).
// "owner" keeps the bot's whole reach, and other events are as before. Against Discord faked at its HTTP boundary,
// with two servers the bot is in: the page's (GUILD) and another (OTHER).
import { test, beforeEach, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { BotEvent, MessageEvent, PageEvent } from "../src/types.ts";
import { ALL_CHANNELS, MemoryBotDirectory, type CreatedChannel } from "../src/discord/directory.ts";
import {
  DiscordBotHost, HostError, PAGE_BUSY, PAGE_CHANNEL_ELSEWHERE, PAGE_DM_ELSEWHERE, PAGE_DM_LINKED, PAGE_ELSEWHERE, PAGE_LOOKUP_SHARE, PAGE_UNCHECKED, SendLimiter, dmLimiter,
  type DiscordHostOptions,
} from "../src/discord/host.ts";
import { TOOL_NAMES } from "../src/runtime/run.ts";
import { serverCommandRefusal, type ServerCommands } from "../src/discord/server-commands.ts";
import { forgetServerListings, lookupChannel } from "../src/discord/channel-lookups.ts";
import { BREAKER_DEFAULTS, type BreakerLimits } from "../src/discord/breaker.ts";
import { DiscordApiError, DiscordRest } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { FakeRest, snowflake, until, type RecordedRequest } from "./discord/fakes.ts";

const APP = "500000000000000001", OWN_APP = "500000000000000002", ME = "500000000000000009";
const GUILD = "100000000000000001", OTHER = "100000000000000002", NOWHERE = "100000000000000009";
// GUILD: a bound channel, a thread under it, a channel nobody bound, one the bot made, a category, a voice channel,
// and two archived threads under the bound channel (not in its open threads). OTHER: a bound channel, a thread under
// it, a channel the bot made there, a category, a voice channel. And a DM, which is in no server.
const BOUND = "200000000000000001", THREAD = "200000000000000002", UNLISTED = "200000000000000003", MADE = "200000000000000004";
const CATEGORY = "200000000000000005", VOICE = "200000000000000006", ARCHIVED = "200000000000000007", UNSEEN_ARCHIVED = "200000000000000008";
const OTHER_BOUND = "200000000000000011", OTHER_THREAD = "200000000000000012", OTHER_MADE = "200000000000000013";
const OTHER_CATEGORY = "200000000000000015", OTHER_VOICE = "200000000000000016";
const DM = "200000000000000021";
// The page's opener (Pat) and Ana are members of GUILD; Bo is a member of OTHER only.
const PAT = "300000000000000001", ANA = "300000000000000002", BO = "300000000000000003";
const ROLE = "400000000000000001", OTHER_ROLE = "400000000000000011", OTHER_MADE_ROLE = "400000000000000012";
const EMOJI = "600000000000000001", OTHER_EMOJI = "600000000000000011", OTHER_MADE_EMOJI = "600000000000000012";
const STICKER = "610000000000000001", OTHER_STICKER = "610000000000000011";
const EVENT = "620000000000000001", OTHER_EVENT = "620000000000000011", OTHER_MADE_EVENT = "620000000000000012";
/** A person's messages (no bot's): what deleteMessage, react and pin take. */
const THEIRS = snowflake(), THEIRS_TOO = snowflake();
/** A PNG's first bytes: what createEmoji and createSticker check. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

// What the fake Discord holds.
type Channel = { id: string; type: number; guild_id?: string; parent_id?: string; name?: string; thread_metadata?: { archived: boolean } };
const CHANNELS = new Map<string, Channel>([
  [BOUND, { id: BOUND, type: 0, guild_id: GUILD, name: "general" }],
  [THREAD, { id: THREAD, type: 11, guild_id: GUILD, parent_id: BOUND, name: "chat" }],
  [UNLISTED, { id: UNLISTED, type: 0, guild_id: GUILD, name: "news" }],
  [MADE, { id: MADE, type: 0, guild_id: GUILD, name: "made-here" }],
  [CATEGORY, { id: CATEGORY, type: 4, guild_id: GUILD, name: "Info" }],
  [VOICE, { id: VOICE, type: 2, guild_id: GUILD, name: "Lounge" }],
  [ARCHIVED, { id: ARCHIVED, type: 11, guild_id: GUILD, parent_id: BOUND, name: "old", thread_metadata: { archived: true } }],
  [UNSEEN_ARCHIVED, { id: UNSEEN_ARCHIVED, type: 11, guild_id: GUILD, parent_id: BOUND, name: "older", thread_metadata: { archived: true } }],
  [OTHER_BOUND, { id: OTHER_BOUND, type: 0, guild_id: OTHER, name: "lobby" }],
  [OTHER_THREAD, { id: OTHER_THREAD, type: 11, guild_id: OTHER, parent_id: OTHER_BOUND, name: "their-chat" }],
  [OTHER_MADE, { id: OTHER_MADE, type: 0, guild_id: OTHER, name: "made-there" }],
  [OTHER_CATEGORY, { id: OTHER_CATEGORY, type: 4, guild_id: OTHER, name: "Theirs" }],
  [OTHER_VOICE, { id: OTHER_VOICE, type: 2, guild_id: OTHER, name: "Their lounge" }],
  // Discord's DM channel has no guild_id.
  [DM, { id: DM, type: 1 }],
]);
/** Channels of OTHER the directory doesn't know (no bot bound them, none made them): the cost tests add them. */
const unknownInOther = new Set<string>();
/** Ids outside GUILD: nothing a member's page call does may ask Discord about them. */
const outside = (id: string) => CHANNELS.get(id)?.guild_id !== GUILD || unknownInOther.has(id);
/** GUILD's listing fails (a 500), for PAGE_UNCHECKED. */
let listingFails = false;
type Server = { name: string; members: string[]; roles: string[]; emojis: string[]; stickers: string[]; events: string[] };
const SERVERS: Record<string, Server> = {
  [GUILD]: { name: "Cafe", members: [PAT, ANA, ME], roles: [ROLE], emojis: [EMOJI], stickers: [STICKER], events: [EVENT] },
  [OTHER]: { name: "Elsewhere", members: [BO, ME], roles: [OTHER_ROLE, OTHER_MADE_ROLE], emojis: [OTHER_EMOJI, OTHER_MADE_EMOJI], stickers: [OTHER_STICKER], events: [OTHER_EVENT, OTHER_MADE_EVENT] },
};
const role = (id: string, guild: string) => ({ id, name: id === guild ? "@everyone" : "Helpers", position: id === guild ? 0 : 1, color: 0, hoist: false, mentionable: true, managed: false, permissions: "0" });
const member = (id: string) => ({ user: { id, username: `user${id.slice(-2)}` }, roles: [], joined_at: "2026-01-01T00:00:00.000Z" });
const scheduled = (id: string, guild: string) => ({
  id, guild_id: guild, name: "Meetup", scheduled_start_time: "2030-01-01T00:00:00.000Z", scheduled_end_time: "2030-01-01T01:00:00.000Z", status: 1, entity_type: 3, entity_metadata: { location: "Park" },
});
const EXPRESSIONS = [
  { kind: "emojis", of: (s: Server) => s.emojis, code: 10014, make: (id: string, _guild: string): object => ({ id, name: "wave" }) },
  { kind: "stickers", of: (s: Server) => s.stickers, code: 10060, make: (id: string, _guild: string): object => ({ id, name: "hello", tags: "wave", description: "", format_type: 1 }) },
  { kind: "scheduled-events", of: (s: Server) => s.events, code: 10070, make: (id: string, guild: string): object => scheduled(id, guild) },
];
const missing = (code: number, message: string) => ({ status: 404, body: { code, message } });
const isThread = (c: Channel) => [10, 11, 12].includes(c.type);

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });
fake.handler = (req) => {
  const path = req.path.split("?")[0]!;
  const method = req.method;
  if (path === "/users/@me") return { body: { id: ME, username: "camel", bot: true } };
  if (path === "/users/@me/channels") return { body: { id: fake.nextId(), type: 1 } };
  let m = /^\/channels\/(\d+)$/.exec(path);
  if (m) {
    const channel = CHANNELS.get(m[1]!) ?? (unknownInOther.has(m[1]!) ? { id: m[1]!, type: 0, guild_id: OTHER, name: "unlisted" } : null);
    return channel ? { body: channel } : missing(10003, "Unknown Channel");
  }
  if (/^\/channels\/\d+\/messages\/pins$/.test(path)) return { body: { has_more: false, items: [] } };
  if (/^\/channels\/\d+\/(messages|threads)$/.test(path)) return method === "GET" ? { body: [] } : { body: { id: fake.nextId() } };
  // A message's edit, delete, reaction or pin, a bulk delete, a permission, a thread's member.
  if (/^\/channels\/\d+\/.+/.test(path)) return { status: 204 };
  m = /^\/guilds\/(\d+)(\/.*)?$/.exec(path);
  if (!m) return undefined;
  const guild = m[1]!, server = SERVERS[guild], sub = m[2] ?? "";
  if (!server) return missing(10004, "Unknown Guild");
  if (sub === "") return { body: { id: guild, name: server.name, owner_id: "300000000000000099" } };
  if (sub === "/channels") {
    if (method !== "GET") return { body: { id: fake.nextId() } };
    if (listingFails && guild === GUILD) return { status: 500, body: { message: "Internal Server Error", code: 0 } };
    return { body: [...CHANNELS.values()].filter(c => c.guild_id === guild && !isThread(c)) };
  }
  if (sub === "/threads/active") return { body: { threads: [...CHANNELS.values()].filter(c => c.guild_id === guild && isThread(c) && !c.thread_metadata?.archived) } };
  if (sub === "/roles") return method === "POST" ? { body: { id: fake.nextId(), name: req.body?.name } } : { body: [guild, ...server.roles].map(id => role(id, guild)) };
  let r = /^\/roles\/(\d+)$/.exec(sub);
  if (r) return r[1] === guild || server.roles.includes(r[1]!) ? (method === "DELETE" ? { status: 204 } : { body: role(r[1]!, guild) }) : missing(10011, "Unknown Role");
  r = /^\/members\/(\d+)$/.exec(sub);
  if (r) {
    // addToServer: 201 with the member.
    if (method === "PUT") return { status: 201, body: member(r[1]!) };
    if (!server.members.includes(r[1]!)) return missing(10007, "Unknown Member");
    return method === "DELETE" ? { status: 204 } : { body: member(r[1]!) };
  }
  if (/^\/members\/\d+\/roles\/\d+$/.test(sub) || /^\/bans\/\d+$/.test(sub)) return { status: 204 };
  if (sub === "/members") return { body: server.members.map(member) };
  if (sub === "/invites") return { body: [] };
  if (sub === "/audit-logs") return { body: { audit_log_entries: [] } };
  for (const { kind, of, code, make } of EXPRESSIONS) {
    if (sub === `/${kind}`) return method === "POST" ? { body: make(fake.nextId(), guild) } : { body: of(server).map(id => make(id, guild)) };
    const e = new RegExp(`^/${kind}/(\\d+)$`).exec(sub);
    if (e) return of(server).includes(e[1]!) ? (method === "DELETE" ? { status: 204 } : { body: make(e[1]!, guild) }) : missing(code, "Unknown");
  }
  return undefined;
};

// The bots: one on camel's shared app, bound to a channel in each server; one on its own app, joined to both, where it
// hears every channel (ALL_CHANNELS: its channels aren't in the directory).
const directory = new MemoryBotDirectory();
await directory.upsertBot({ id: "shared1", name: "helper" });
for (const user of [ANA, BO, PAT]) await directory.recordChoice("shared1", user, Date.now());
await directory.bind("shared1", GUILD, [BOUND]);
await directory.bind("shared1", OTHER, [OTHER_BOUND]);
await directory.upsertBot({ id: "own1", name: "ownbot" });
await directory.setApp("own1", OWN_APP);
await directory.bind("own1", GUILD, ALL_CHANNELS, { joined: true });
await directory.bind("own1", OTHER, ALL_CHANNELS, { joined: true });

type Bot = { kind: "shared" | "own"; label: string; bot: string; options: Partial<DiscordHostOptions> };
const SHARED: Bot = { kind: "shared", label: "a shared-app bot", bot: "shared1", options: {} };
const OWN: Bot = { kind: "own", label: "an own-app bot", bot: "own1", options: { ownApp: true, applicationId: OWN_APP } };
/**
 * A channel or thread outside GUILD: the same words whether the directory knows it is OTHER's (the shared bot's bound
 * one, either bot's made one) or GUILD's listing lacks it (the own app hears every channel: none is in the directory).
 */
const CHANNEL = PAGE_CHANNEL_ELSEWHERE;
/** Each bot's own messages, which edit and delete take. */
const SENT: Record<string, Record<string, string>> = {};
for (const { bot } of [SHARED, OWN]) {
  SENT[bot] = { [BOUND]: snowflake(), [OTHER_BOUND]: snowflake() };
  for (const [channel, message] of Object.entries(SENT[bot]!)) await directory.recordSent(bot, channel, message);
}

/** What each bot made, in the directory: an owner's delete of one forgets it, so it is made again before each test. */
async function remember(bot: string, id: string, kind: CreatedChannel["kind"], guild: string): Promise<void> {
  if (await directory.createdChannel(bot, id)) return;
  const key = `made:${bot}:${id}:${snowflake()}`;
  await directory.startCreate(bot, key, { guild, parent: null, kind, name: "made" });
  await directory.finishCreate(bot, key, id);
}
let left: Array<[string, string]> = [];
/** The servers getPresence asked about (the node's gateway answers it, not REST). */
let presenceAsked: string[] = [];
async function reset(): Promise<void> {
  fake.requests.length = 0;
  left = [];
  presenceAsked = [];
  listingFails = false;
  forgetServerListings();
  for (const { bot } of [SHARED, OWN]) {
    await remember(bot, MADE, "channel", GUILD);
    await remember(bot, OTHER_MADE, "channel", OTHER);
    await remember(bot, OTHER_MADE_ROLE, "role", OTHER);
    await remember(bot, OTHER_MADE_EMOJI, "emoji", OTHER);
    await remember(bot, OTHER_MADE_EVENT, "event", OTHER);
  }
}
beforeEach(reset);

// Every capability these calls need, so each refusal is the page's server, not a missing one.
const ALL: DiscordHostOptions["capabilities"] = {
  channels: true, history: true, moderation: true, roles: true, manageRoles: true, manageChannels: true, messages: true, manageExpressions: true,
  pins: true, scheduledEvents: true, manageEvents: true, joinServers: true, moveMembers: true, members: true, presence: true, invites: true, audit: true,
};
// The moderation breaker out of the way: owners' kicks and deletes add up across tests.
const BREAKER: BreakerLimits = { ...BREAKER_DEFAULTS, max: Object.fromEntries(Object.keys(BREAKER_DEFAULTS.max).map(kind => [kind, 100_000])) as BreakerLimits["max"] };

let calls = 0;
/** A page method's call in GUILD, from the web, made by Pat with `rights`. */
function page(bot: string, rights: PageEvent["call"]["rights"], fields: Partial<PageEvent["call"]> = {}): PageEvent {
  const call: PageEvent["call"] = { id: `call-${++calls}`, user: { id: PAT, name: "Pat" }, rights, guild: { id: GUILD, name: "Cafe" }, channel: null, surface: "web", instance: null, preview: false, ...fields };
  return { kind: "page", bot, guild: GUILD, channel: call.channel, at: Date.now(), user: call.user, op: "method", name: "act", args: {}, call };
}
const message = (bot: string): MessageEvent => ({
  kind: "message", bot, guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(), message: { id: snowflake(), content: "!go", mentionsBot: true },
});
const host = (b: Bot, event: BotEvent, options: Partial<DiscordHostOptions> = {}) => new DiscordBotHost({
  rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event, maxActionsPerEvent: 100, capabilities: ALL, threads: new ThreadMap(),
  breaker: BREAKER, leave: async (bot, guild) => { left.push([bot, guild]); },
  presence: async (_app, guild) => { presenceAsked.push(guild); return { status: "online", customStatus: null, activities: [] }; },
  authorizations: { link: async () => "https://discord.com/oauth2/authorize", accessToken: async () => "token", forget: async () => {} },
  ...b.options, ...options,
});

const said = (r: RecordedRequest) => `${r.method} ${r.path.split("?")[0]}`;
const LISTING = [`GET /guilds/${GUILD}/channels`, `GET /guilds/${GUILD}/threads/active`];
const listingReads = () => fake.find("GET", `/guilds/${GUILD}/channels`).length;
/**
 * A request into OTHER: its server's routes, or anything about a channel outside GUILD (a DM's too) but the page
 * check's one read of it by id (GET /channels/{id}: `outsideReads`), which tells its server and changes nothing.
 */
function intoOther(r: RecordedRequest): boolean {
  const path = r.path.split("?")[0]!;
  if (path.startsWith(`/guilds/${OTHER}`) || path.startsWith(`/guilds/${NOWHERE}`)) return true;
  const m = /^\/channels\/(\d+)(\/.*)?$/.exec(path);
  return !!m && outside(m[1]!) && (m[2] !== undefined || r.method !== "GET");
}
/** The channels outside GUILD that were read by id. */
const outsideReads = (asked: string[]) => asked.map(line => /^GET \/channels\/(\d+)$/.exec(line)?.[1]).filter((id): id is string => !!id && outside(id));
/** Whether the bot's directory knows a channel's server (bound, or made), so the page check reads nothing about it. */
const knows = (b: Bot, id: string) => id === OTHER_MADE || (b.kind === "shared" && id === OTHER_BOUND);

/** `run` is refused (PAGE_ELSEWHERE unless said), changing nothing in Discord and asking nothing of OTHER. */
async function refusedElsewhere(run: () => Promise<unknown>, label: string, refusal: string | RegExp = PAGE_ELSEWHERE): Promise<string[]> {
  fake.requests.length = 0;
  await assert.rejects(run(), (error: unknown) => {
    assert.ok(error instanceof HostError, `${label}: ${error}`);
    if (typeof refusal === "string") assert.equal(error.message, refusal, label);
    else assert.match(error.message, refusal, label);
    return true;
  }, label);
  const asked = fake.requests.map(said);
  assert.deepEqual(fake.requests.filter(r => r.method !== "GET").map(said), [], `${label}: changed nothing in Discord`);
  assert.deepEqual(fake.requests.filter(intoOther).map(said), [], `${label}: asked nothing about the other server or its channels`);
  assert.equal(new Set(asked).size, asked.length, `${label}: read nothing twice (${asked.join(", ")})`);
  return asked;
}

/** `run` works, and asked what `reach` says (`${method} ${path}`), or `reach` holds after it. */
async function reaches(run: () => Promise<unknown>, label: string, reach: RegExp | (() => boolean)): Promise<void> {
  fake.requests.length = 0;
  await run();
  const asked = fake.requests.map(said);
  assert.ok(typeof reach === "function" ? reach() : asked.some(line => reach.test(line)), `${label}: reached ${reach} (asked: ${asked.join(", ")})`);
}
const to = (method: string, path: string) => new RegExp(`^${method} ${path}$`);

interface Case {
  name: string;
  /** The call with its target outside GUILD. */
  other: (h: DiscordBotHost, bot: string) => Promise<unknown>;
  /** The same call with its target in GUILD, which works for a member. */
  here?: (h: DiscordBotHost, bot: string) => Promise<unknown>;
  /** The owner's call into OTHER, when not `other`. */
  owner?: (h: DiscordBotHost, bot: string) => Promise<unknown>;
  /** What the owner's call reaches in OTHER. */
  reach?: RegExp | (() => boolean);
  /** The refusal, when not PAGE_ELSEWHERE. */
  refusal?: string | RegExp;
  /** The channel outside GUILD it names: read once by id when the directory doesn't know its server, else not at all. */
  target?: string;
  only?: Bot["kind"];
}

/** Each case on each bot: refused for a member and a manager; `here` works; the owner's reaches OTHER. */
async function runCases(t: TestContext, cases: Case[]): Promise<void> {
  for (const b of [SHARED, OWN]) {
    for (const [i, c] of cases.entries()) {
      if (c.only && c.only !== b.kind) continue;
      await t.test(`${b.label}: ${c.name}`, async () => {
        await reset();
        for (const rights of ["member", "manager"] as const) {
          const asked = await refusedElsewhere(() => c.other(host(b, page(b.bot, rights)), b.bot), `${b.label}, ${rights}: ${c.name}`, c.refusal);
          assert.deepEqual(outsideReads(asked), c.target && !knows(b, c.target) ? [c.target] : [], `${b.label}, ${rights}: ${c.name}: what was read of outside channels`);
        }
        assert.deepEqual(left, [], "left no server");
        if (c.here) await c.here(host(b, page(b.bot, i % 2 ? "manager" : "member")), b.bot);
        if (c.reach) await reaches(() => (c.owner ?? c.other)(host(b, page(b.bot, "owner")), b.bot), `${b.label}, owner: ${c.name}`, c.reach);
      });
    }
  }
}

test("1. a server argument: only the page's server, for every kind of call that takes one", async (t) => {
  await runCases(t, [
    { name: "listChannels", other: h => h.listChannels(OTHER), here: h => h.listChannels(GUILD), reach: to("GET", `/guilds/${OTHER}/channels`) },
    { name: "getServer", other: h => h.getServer(OTHER), here: async h => assert.equal((await h.getServer(GUILD)).name, "Cafe"), reach: to("GET", `/guilds/${OTHER}`) },
    { name: "fetchMember", other: h => h.fetchMember(OTHER, BO), here: async h => assert.equal((await h.fetchMember(GUILD, ANA))?.id, ANA), reach: to("GET", `/guilds/${OTHER}/members/${BO}`) },
    { name: "memberPermissions", other: h => h.memberPermissions(OTHER, BO, null), here: h => h.memberPermissions(GUILD, ANA, null), reach: to("GET", `/guilds/${OTHER}/members/${BO}`) },
    { name: "listRoles", other: h => h.listRoles(OTHER), here: h => h.listRoles(GUILD), reach: to("GET", `/guilds/${OTHER}/roles`) },
    { name: "getRole", other: h => h.getRole(OTHER, OTHER_ROLE), here: async h => assert.equal((await h.getRole(GUILD, ROLE))?.id, ROLE), reach: to("GET", `/guilds/${OTHER}/roles/${OTHER_ROLE}`) },
    { name: "botRole", other: h => h.botRole(OTHER), here: h => h.botRole(GUILD), reach: to("GET", `/guilds/${OTHER}/members/${ME}`) },
    { name: "kick", other: h => h.kick(OTHER, BO, {}), here: h => h.kick(GUILD, ANA, {}), reach: to("DELETE", `/guilds/${OTHER}/members/${BO}`) },
    { name: "ban", other: h => h.ban(OTHER, BO, { reason: "spam" }), here: h => h.ban(GUILD, ANA, {}), reach: to("PUT", `/guilds/${OTHER}/bans/${BO}`) },
    { name: "unban", other: h => h.unban(OTHER, BO, {}), here: h => h.unban(GUILD, ANA, {}), reach: to("DELETE", `/guilds/${OTHER}/bans/${BO}`) },
    { name: "timeout", other: h => h.timeout(OTHER, BO, 60, {}), here: h => h.timeout(GUILD, ANA, 60, {}), reach: to("PATCH", `/guilds/${OTHER}/members/${BO}`) },
    { name: "setNickname", other: h => h.setNickname(OTHER, BO, "Bobby", {}), here: h => h.setNickname(GUILD, ANA, "Annie", {}), reach: to("PATCH", `/guilds/${OTHER}/members/${BO}`) },
    { name: "moveMember (a disconnect)", other: h => h.moveMember(OTHER, BO, null, {}), here: h => h.moveMember(GUILD, ANA, null, {}), reach: to("PATCH", `/guilds/${OTHER}/members/${BO}`) },
    { name: "addRole", other: h => h.addRole(OTHER, BO, OTHER_ROLE, {}), here: h => h.addRole(GUILD, ANA, ROLE, {}), reach: to("PUT", `/guilds/${OTHER}/members/${BO}/roles/${OTHER_ROLE}`) },
    { name: "removeRole", other: h => h.removeRole(OTHER, BO, OTHER_ROLE, {}), here: h => h.removeRole(GUILD, ANA, ROLE, {}), reach: to("DELETE", `/guilds/${OTHER}/members/${BO}/roles/${OTHER_ROLE}`) },
    { name: "listMembers", other: h => h.listMembers(OTHER, {}), here: h => h.listMembers(GUILD, {}), reach: to("GET", `/guilds/${OTHER}/members`) },
    { name: "getPresence", only: "own", other: h => h.getPresence(BO, OTHER), here: h => h.getPresence(ANA, GUILD), reach: () => presenceAsked.join() === [GUILD, OTHER].join() },
    { name: "listInvites", other: h => h.listInvites(OTHER), here: h => h.listInvites(GUILD), reach: to("GET", `/guilds/${OTHER}/invites`) },
    { name: "fetchAuditLog", other: h => h.fetchAuditLog(OTHER, {}), here: h => h.fetchAuditLog(GUILD, {}), reach: to("GET", `/guilds/${OTHER}/audit-logs`) },
    { name: "createChannel", other: h => h.createChannel({ name: "new", guild: OTHER }), here: h => h.createChannel({ name: "new", guild: GUILD }), reach: to("POST", `/guilds/${OTHER}/channels`) },
    { name: "createRole", other: h => h.createRole({ name: "New", guild: OTHER }), here: h => h.createRole({ name: "New", guild: GUILD }), reach: to("POST", `/guilds/${OTHER}/roles`) },
    { name: "listEmojis", other: h => h.listEmojis(OTHER), here: h => h.listEmojis(GUILD), reach: to("GET", `/guilds/${OTHER}/emojis`) },
    { name: "createEmoji", other: h => h.createEmoji({ guild: OTHER, name: "wave", image: { data: PNG } }), here: h => h.createEmoji({ guild: GUILD, name: "wave", image: { data: PNG } }), reach: to("POST", `/guilds/${OTHER}/emojis`) },
    {
      name: "createSticker", other: h => h.createSticker({ guild: OTHER, name: "wave", tags: "👋", image: { data: PNG } }), here: h => h.createSticker({ guild: GUILD, name: "wave", tags: "👋", image: { data: PNG } }),
      reach: to("POST", `/guilds/${OTHER}/stickers`),
    },
    {
      name: "createScheduledEvent", other: h => h.createScheduledEvent({ guild: OTHER, name: "Meetup", start: Date.now() + 86_400_000, location: "Park" }),
      here: h => h.createScheduledEvent({ guild: GUILD, name: "Meetup", start: Date.now() + 86_400_000, location: "Park" }), reach: to("POST", `/guilds/${OTHER}/scheduled-events`),
    },
    { name: "listStickers", other: h => h.listStickers(OTHER), here: h => h.listStickers(GUILD), reach: to("GET", `/guilds/${OTHER}/stickers`) },
    { name: "listScheduledEvents", other: h => h.listScheduledEvents(OTHER), here: h => h.listScheduledEvents(GUILD), reach: to("GET", `/guilds/${OTHER}/scheduled-events`) },
    {
      name: "leaveServer", other: h => h.leaveServer(OTHER), here: async (h, bot) => { assert.deepEqual(await h.leaveServer(GUILD), { left: true }); assert.deepEqual(left, [[bot, GUILD]]); },
      reach: () => left.some(([, guild]) => guild === OTHER),
    },
    { name: "addToServer", only: "own", other: h => h.addToServer(OTHER, BO), here: h => h.addToServer(GUILD, ANA), reach: to("PUT", `/guilds/${OTHER}/members/${BO}`) },
  ]);
});

test("1b. a server the bot isn't in gets a member the same words as one it is in; the owner still hears which", async (t) => {
  const notAdded = /only (in )?servers (the bot|it) is added to/;
  const serverCalls: Array<[string, (h: DiscordBotHost, guild: string) => Promise<unknown>]> = [
    ["listChannels", (h, g) => h.listChannels(g)], ["getServer", (h, g) => h.getServer(g)], ["fetchMember", (h, g) => h.fetchMember(g, BO)],
    ["listRoles", (h, g) => h.listRoles(g)], ["kick", (h, g) => h.kick(g, BO, {})], ["createChannel", (h, g) => h.createChannel({ name: "new", guild: g })],
    ["listEmojis", (h, g) => h.listEmojis(g)], ["listScheduledEvents", (h, g) => h.listScheduledEvents(g)], ["leaveServer", (h, g) => h.leaveServer(g)],
  ];
  for (const b of [SHARED, OWN]) {
    await t.test(b.label, async () => {
      for (const [name, call] of serverCalls) {
        for (const guild of [OTHER, NOWHERE]) await refusedElsewhere(() => call(host(b, page(b.bot, "member")), guild), `member's ${name}(${guild})`);
        fake.requests.length = 0;
        if (name === "leaveServer") assert.deepEqual(await call(host(b, page(b.bot, "owner")), NOWHERE), { left: false });
        else await assert.rejects(call(host(b, page(b.bot, "owner")), NOWHERE), notAdded, `owner's ${name}`);
        assert.deepEqual(fake.requests.filter(intoOther).map(said), []);
      }
      assert.deepEqual(left, []);
    });
  }
});

test("2. a channel in another server: refused before anything asks Discord about it", async (t) => {
  await runCases(t, [
    { name: "getChannel", refusal: CHANNEL, target: OTHER_BOUND, other: h => h.getChannel(OTHER_BOUND), here: async h => assert.equal((await h.getChannel(BOUND)).guild, GUILD), reach: to("GET", `/channels/${OTHER_BOUND}`) },
    { name: "checkChannel", refusal: CHANNEL, target: OTHER_BOUND, other: h => h.checkChannel(OTHER_BOUND), here: h => h.checkChannel(BOUND), reach: () => true },
    { name: "send", refusal: CHANNEL, target: OTHER_BOUND, other: h => h.send(OTHER_BOUND, "hi"), here: h => h.send(BOUND, "hi"), reach: to("POST", `/channels/${OTHER_BOUND}/messages`) },
    { name: "fetchMessages", refusal: CHANNEL, target: OTHER_BOUND, other: h => h.fetchMessages(OTHER_BOUND, {}), here: h => h.fetchMessages(BOUND, {}), reach: to("GET", `/channels/${OTHER_BOUND}/messages`) },
    { name: "editChannel", refusal: CHANNEL, target: OTHER_BOUND, other: h => h.editChannel(OTHER_BOUND, { name: "renamed" }), here: h => h.editChannel(BOUND, { name: "renamed" }), reach: to("PATCH", `/channels/${OTHER_BOUND}`) },
    { name: "lockChannel", refusal: CHANNEL, target: OTHER_BOUND, other: h => h.lockChannel(OTHER_BOUND), here: h => h.lockChannel(BOUND), reach: to("PUT", `/channels/${OTHER_BOUND}/permissions/${OTHER}`) },
    { name: "hideChannel", refusal: CHANNEL, target: OTHER_BOUND, other: h => h.hideChannel(OTHER_BOUND), here: h => h.hideChannel(BOUND), reach: to("PUT", `/channels/${OTHER_BOUND}/permissions/${OTHER}`) },
    {
      name: "setPermissions", refusal: CHANNEL, target: OTHER_BOUND, other: h => h.setPermissions(OTHER_BOUND, { role: OTHER_ROLE }, { allow: ["view"] }), here: h => h.setPermissions(BOUND, { role: ROLE }, { allow: ["view"] }),
      reach: to("PUT", `/channels/${OTHER_BOUND}/permissions/${OTHER_ROLE}`),
    },
    { name: "cloneChannel", refusal: CHANNEL, target: OTHER_BOUND, other: h => h.cloneChannel(OTHER_BOUND), here: h => h.cloneChannel(BOUND), reach: to("POST", `/guilds/${OTHER}/channels`) },
    { name: "createThread", refusal: CHANNEL, target: OTHER_BOUND, other: h => h.createThread(OTHER_BOUND, { name: "help" }), here: h => h.createThread(BOUND, { name: "help" }), reach: to("POST", `/channels/${OTHER_BOUND}/threads`) },
  ]);
});

test("2b. a channel inside another argument (a category, a voice channel, a permission check's, an event's place): checked first", async (t) => {
  const soon = () => Date.now() + 86_400_000;
  await runCases(t, [
    {
      name: "createChannel's category", refusal: PAGE_CHANNEL_ELSEWHERE, target: OTHER_CATEGORY, other: h => h.createChannel({ name: "new", guild: GUILD, category: OTHER_CATEGORY }),
      here: h => h.createChannel({ name: "new", guild: GUILD, category: CATEGORY }), owner: h => h.createChannel({ name: "new", guild: OTHER, category: OTHER_CATEGORY }), reach: to("POST", `/guilds/${OTHER}/channels`),
    },
    {
      name: "editChannel's category", refusal: PAGE_CHANNEL_ELSEWHERE, target: OTHER_CATEGORY, other: h => h.editChannel(BOUND, { category: OTHER_CATEGORY }),
      here: h => h.editChannel(BOUND, { category: CATEGORY }), owner: h => h.editChannel(OTHER_BOUND, { category: OTHER_CATEGORY }), reach: to("PATCH", `/channels/${OTHER_BOUND}`),
    },
    {
      name: "moveMember's channel", refusal: PAGE_CHANNEL_ELSEWHERE, target: OTHER_VOICE, other: h => h.moveMember(GUILD, ANA, OTHER_VOICE, {}),
      here: h => h.moveMember(GUILD, ANA, VOICE, {}), owner: h => h.moveMember(OTHER, BO, OTHER_VOICE, {}), reach: to("PATCH", `/guilds/${OTHER}/members/${BO}`),
    },
    {
      name: "memberPermissions' channel (bound in OTHER)", refusal: CHANNEL, target: OTHER_BOUND, other: h => h.memberPermissions(GUILD, ANA, OTHER_BOUND),
      here: h => h.memberPermissions(GUILD, ANA, BOUND), owner: h => h.memberPermissions(OTHER, BO, OTHER_BOUND), reach: to("GET", `/channels/${OTHER_BOUND}`),
    },
    {
      name: "memberPermissions' channel (a thread in OTHER)", refusal: PAGE_CHANNEL_ELSEWHERE, target: OTHER_THREAD, other: h => h.memberPermissions(GUILD, ANA, OTHER_THREAD),
      here: h => h.memberPermissions(GUILD, ANA, THREAD), owner: h => h.memberPermissions(OTHER, BO, OTHER_THREAD), reach: to("GET", `/channels/${OTHER_THREAD}`),
    },
    {
      name: "createScheduledEvent's channel", refusal: PAGE_CHANNEL_ELSEWHERE, target: OTHER_VOICE, other: h => h.createScheduledEvent({ guild: GUILD, name: "Meetup", start: soon(), channel: OTHER_VOICE }),
      here: h => h.createScheduledEvent({ guild: GUILD, name: "Meetup", start: soon(), channel: VOICE }),
      owner: h => h.createScheduledEvent({ guild: OTHER, name: "Meetup", start: soon(), channel: OTHER_VOICE }), reach: to("POST", `/guilds/${OTHER}/scheduled-events`),
    },
    {
      name: "editScheduledEvent's channel", refusal: PAGE_CHANNEL_ELSEWHERE, target: OTHER_VOICE, other: h => h.editScheduledEvent(EVENT, { channel: OTHER_VOICE }),
      here: h => h.editScheduledEvent(EVENT, { channel: VOICE }), owner: h => h.editScheduledEvent(OTHER_EVENT, { channel: OTHER_VOICE }), reach: to("PATCH", `/guilds/${OTHER}/scheduled-events/${OTHER_EVENT}`),
    },
  ]);
});

test("3. a thread in another server: refused, as its channel is", async (t) => {
  const refusal = PAGE_CHANNEL_ELSEWHERE;
  await runCases(t, [
    { name: "editThread", refusal, target: OTHER_THREAD, other: h => h.editThread(OTHER_THREAD, { archived: true }), here: h => h.editThread(THREAD, { archived: true }), reach: to("PATCH", `/channels/${OTHER_THREAD}`) },
    { name: "deleteChannel", refusal, target: OTHER_THREAD, other: h => h.deleteChannel(OTHER_THREAD), here: h => h.deleteChannel(THREAD), reach: to("DELETE", `/channels/${OTHER_THREAD}`) },
    { name: "send", refusal, target: OTHER_THREAD, other: h => h.send(OTHER_THREAD, "hi"), here: h => h.send(THREAD, "hi"), reach: to("POST", `/channels/${OTHER_THREAD}/messages`) },
    { name: "fetchMessages", refusal, target: OTHER_THREAD, other: h => h.fetchMessages(OTHER_THREAD, {}), here: h => h.fetchMessages(THREAD, {}), reach: to("GET", `/channels/${OTHER_THREAD}/messages`) },
    { name: "addMember", refusal, target: OTHER_THREAD, other: h => h.addMember(OTHER_THREAD, BO), here: h => h.addMember(THREAD, ANA), reach: to("PUT", `/channels/${OTHER_THREAD}/thread-members/${BO}`) },
    { name: "removeMember", refusal, target: OTHER_THREAD, other: h => h.removeMember(OTHER_THREAD, BO), here: h => h.removeMember(THREAD, ANA), reach: to("DELETE", `/channels/${OTHER_THREAD}/thread-members/${BO}`) },
    { name: "getChannel", refusal, target: OTHER_THREAD, other: h => h.getChannel(OTHER_THREAD), here: h => h.getChannel(THREAD), reach: to("GET", `/channels/${OTHER_THREAD}`) },
  ]);
});

test("4. a message, through its channel in another server: refused", async (t) => {
  const refusal = CHANNEL;
  await runCases(t, [
    { name: "edit", refusal, target: OTHER_BOUND, other: (h, bot) => h.edit(OTHER_BOUND, SENT[bot]![OTHER_BOUND]!, "edited"), here: (h, bot) => h.edit(BOUND, SENT[bot]![BOUND]!, "edited"), reach: to("PATCH", `/channels/${OTHER_BOUND}/messages/\\d+`) },
    { name: "delete (its own)", refusal, target: OTHER_BOUND, other: (h, bot) => h.delete(OTHER_BOUND, SENT[bot]![OTHER_BOUND]!), here: (h, bot) => h.delete(BOUND, SENT[bot]![BOUND]!), reach: to("DELETE", `/channels/${OTHER_BOUND}/messages/\\d+`) },
    { name: "deleteMessage", refusal, target: OTHER_BOUND, other: h => h.deleteMessage(OTHER_BOUND, THEIRS, {}), here: h => h.deleteMessage(BOUND, THEIRS, {}), reach: to("DELETE", `/channels/${OTHER_BOUND}/messages/${THEIRS}`) },
    {
      name: "deleteMessages", refusal, target: OTHER_BOUND, other: h => h.deleteMessages(OTHER_BOUND, [THEIRS, THEIRS_TOO], {}), here: h => h.deleteMessages(BOUND, [THEIRS, THEIRS_TOO], {}),
      reach: to("POST", `/channels/${OTHER_BOUND}/messages/bulk-delete`),
    },
    { name: "react", refusal, target: OTHER_BOUND, other: h => h.react(OTHER_BOUND, THEIRS, "👍"), here: h => h.react(BOUND, THEIRS, "👍"), reach: to("PUT", `/channels/${OTHER_BOUND}/messages/${THEIRS}/reactions/.+/@me`) },
    { name: "pin", refusal, target: OTHER_BOUND, other: h => h.pin(OTHER_BOUND, THEIRS), here: h => h.pin(BOUND, THEIRS), reach: to("PUT", `/channels/${OTHER_BOUND}/messages/pins/${THEIRS}`) },
    { name: "unpin", refusal, target: OTHER_BOUND, other: h => h.unpin(OTHER_BOUND, THEIRS), here: h => h.unpin(BOUND, THEIRS), reach: to("DELETE", `/channels/${OTHER_BOUND}/messages/pins/${THEIRS}`) },
    { name: "listPins", refusal, target: OTHER_BOUND, other: h => h.listPins(OTHER_BOUND, {}), here: h => h.listPins(BOUND, {}), reach: to("GET", `/channels/${OTHER_BOUND}/messages/pins`) },
  ]);
});

test("5. a DM channel (in no server): refused, without asking Discord about it", async (t) => {
  const refusal = PAGE_CHANNEL_ELSEWHERE;
  await runCases(t, [
    { name: "send", refusal, target: DM, other: h => h.send(DM, "hi") },
    { name: "fetchMessages", refusal, target: DM, other: h => h.fetchMessages(DM, {}) },
    { name: "edit", refusal, target: DM, other: h => h.edit(DM, THEIRS, "edited") },
    { name: "react", refusal, target: DM, other: h => h.react(DM, THEIRS, "👍") },
    { name: "requirePublicChannelCapability", refusal, target: DM, other: h => h.requirePublicChannelCapability("messages", DM) },
  ]);
});

test("6. an id that doesn't say its server: looked for in the page's server only; what the bot made elsewhere is refused by its record", async (t) => {
  const notHere = /takes (a role|an emoji|a sticker|a scheduled event) (in|of) a server the bot is added to/;
  await runCases(t, [
    { name: "editRole", refusal: notHere, other: h => h.editRole(OTHER_ROLE, { name: "Renamed" }), here: h => h.editRole(ROLE, { name: "Renamed" }), reach: to("PATCH", `/guilds/${OTHER}/roles/${OTHER_ROLE}`) },
    { name: "deleteRole", refusal: notHere, other: h => h.deleteRole(OTHER_ROLE), here: h => h.deleteRole(ROLE), reach: to("DELETE", `/guilds/${OTHER}/roles/${OTHER_ROLE}`) },
    { name: "deleteEmoji", refusal: notHere, other: h => h.deleteEmoji(OTHER_EMOJI), here: h => h.deleteEmoji(EMOJI), reach: to("DELETE", `/guilds/${OTHER}/emojis/${OTHER_EMOJI}`) },
    { name: "deleteSticker", refusal: notHere, other: h => h.deleteSticker(OTHER_STICKER), here: h => h.deleteSticker(STICKER), reach: to("DELETE", `/guilds/${OTHER}/stickers/${OTHER_STICKER}`) },
    {
      name: "editScheduledEvent", refusal: notHere, other: h => h.editScheduledEvent(OTHER_EVENT, { name: "Renamed" }), here: h => h.editScheduledEvent(EVENT, { name: "Renamed" }),
      reach: to("PATCH", `/guilds/${OTHER}/scheduled-events/${OTHER_EVENT}`),
    },
    { name: "deleteScheduledEvent", refusal: notHere, other: h => h.deleteScheduledEvent(OTHER_EVENT), here: h => h.deleteScheduledEvent(EVENT), reach: to("DELETE", `/guilds/${OTHER}/scheduled-events/${OTHER_EVENT}`) },
    // What it made in OTHER: the directory's record names OTHER, so nothing is asked at all. A role, emoji or event is
    // another server's thing; a channel gets a channel's words.
    { name: "editRole (one it made in OTHER)", other: h => h.editRole(OTHER_MADE_ROLE, { name: "Renamed" }), reach: to("PATCH", `/guilds/${OTHER}/roles/${OTHER_MADE_ROLE}`) },
    { name: "deleteEmoji (one it made in OTHER)", other: h => h.deleteEmoji(OTHER_MADE_EMOJI), reach: to("DELETE", `/guilds/${OTHER}/emojis/${OTHER_MADE_EMOJI}`) },
    { name: "editScheduledEvent (one it made in OTHER)", other: h => h.editScheduledEvent(OTHER_MADE_EVENT, { name: "Renamed" }), reach: to("PATCH", `/guilds/${OTHER}/scheduled-events/${OTHER_MADE_EVENT}`) },
    { name: "send (a channel it made in OTHER)", refusal: CHANNEL, target: OTHER_MADE, other: h => h.send(OTHER_MADE, "hi"), here: h => h.send(MADE, "hi"), reach: to("POST", `/channels/${OTHER_MADE}/messages`) },
    { name: "editChannel (a channel it made in OTHER)", refusal: CHANNEL, target: OTHER_MADE, other: h => h.editChannel(OTHER_MADE, { name: "renamed" }), here: h => h.editChannel(MADE, { name: "renamed" }), reach: to("PATCH", `/channels/${OTHER_MADE}`) },
    {
      name: "setPermissions (a channel it made in OTHER)", refusal: CHANNEL, target: OTHER_MADE, other: h => h.setPermissions(OTHER_MADE, { role: OTHER_ROLE }, { allow: ["view"] }),
      here: h => h.setPermissions(MADE, { role: ROLE }, { allow: ["view"] }), reach: to("PUT", `/channels/${OTHER_MADE}/permissions/${OTHER_ROLE}`),
    },
    { name: "deleteChannel (a channel it made in OTHER)", refusal: CHANNEL, target: OTHER_MADE, other: h => h.deleteChannel(OTHER_MADE), reach: to("DELETE", `/channels/${OTHER_MADE}`) },
  ]);
});

test("7. DMs: only to members of the page's server, without asking Discord about other servers' members", async (t) => {
  for (const b of [SHARED, OWN]) {
    await t.test(b.label, async () => {
      await reset();
      assert.ok((await host(b, page(b.bot, "member")).dm(ANA, "hi")).id);
      assert.deepEqual(fake.find("POST", "/users/@me/channels").map(r => r.body.recipient_id), [ANA], "Ana is in the page's server");
      for (const rights of ["member", "manager"] as const) {
        const asked = await refusedElsewhere(() => host(b, page(b.bot, rights)).dm(BO, "hi"), `${rights}'s DM to Bo`, PAGE_DM_ELSEWHERE);
        assert.deepEqual(asked.filter(line => line.includes("/members/")), [`GET /guilds/${GUILD}/members/${BO}`], "only the page's server is asked");
        await refusedElsewhere(() => host(b, page(b.bot, rights)).dm(ANA, "hi", { guild: OTHER }), `${rights}'s DM through OTHER`);
        fake.requests.length = 0;
        assert.equal(await host(b, page(b.bot, rights)).sharesServer(BO), false);
        assert.equal(await host(b, page(b.bot, rights)).sharesServer(ANA), true);
        assert.deepEqual(fake.requests.filter(intoOther).map(said), [], "sharesServer asked nothing of OTHER");
      }
      // The owner's DM finds Bo in OTHER.
      await reaches(() => host(b, page(b.bot, "owner")).dm(BO, "hi"), "owner's DM to Bo", to("GET", `/guilds/${OTHER}/members/${BO}`));
      assert.deepEqual(fake.find("POST", "/users/@me/channels").map(r => r.body.recipient_id), [BO]);
      assert.equal(await host(b, page(b.bot, "owner")).sharesServer(BO), true);
    });
  }
  await t.test(`${SHARED.label}: a page in a server that added it through its link DMs only its opener`, async () => {
    await reset();
    const consent = () => ({ name: "helper", url: null, servers: new Map([[GUILD, (1n << 50n) - 1n]]), capabilities: new Map([[GUILD, new Set(["messages"])]]) });
    const linked = (rights: PageEvent["call"]["rights"]) => host(SHARED, page(SHARED.bot, rights), { publicConsent: consent() });
    for (const rights of ["member", "manager"] as const) {
      const asked = await refusedElsewhere(() => linked(rights).dm(ANA, "hi"), `${rights}'s DM to Ana`, PAGE_DM_LINKED);
      assert.deepEqual(asked.filter(line => line.includes("/members/")), [], "not even GUILD is asked about her");
    }
    assert.ok((await linked("member").dm(PAT, "your answer")).id);
    assert.deepEqual(fake.find("POST", "/users/@me/channels").map(r => r.body.recipient_id), [PAT]);
  });
});

test("8. the checks other hosts call (voice, Roblox ranks, ER:LC): another server, or its channel, is refused", async (t) => {
  await runCases(t, [
    {
      name: "requirePublicGuild (what the voice host's list keeps calls by)", other: h => h.requirePublicGuild(OTHER),
      here: async h => { for (const none of [GUILD, null, "", undefined as unknown as string]) await h.requirePublicGuild(none); }, reach: () => true,
    },
    {
      name: "requirePublicCapability", other: h => h.requirePublicCapability("moderation", OTHER),
      here: async h => { await h.requirePublicCapability("moderation", GUILD); await h.requirePublicCapability(["roles", "moderation"], null); }, reach: () => true,
    },
    {
      name: "requirePublicChannelCapability (a channel)", refusal: CHANNEL, target: OTHER_BOUND, other: h => h.requirePublicChannelCapability("history", OTHER_BOUND),
      here: h => h.requirePublicChannelCapability("history", BOUND), reach: () => true,
    },
    {
      name: "requirePublicChannelCapability (a thread)", refusal: PAGE_CHANNEL_ELSEWHERE, target: OTHER_THREAD, other: h => h.requirePublicChannelCapability(["history", "messages"], OTHER_THREAD),
      here: h => h.requirePublicChannelCapability("history", THREAD), reach: () => true,
    },
  ]);
  for (const b of [SHARED, OWN]) {
    await t.test(`${b.label}: actOutside (a Roblox rank change)`, async () => {
      await reset();
      const done: string[] = [];
      const rank = (h: DiscordBotHost, guild: string) => h.actOutside("setRank", "robloxSetRank", guild, "12345", undefined, "set Roblox rank", async () => { done.push(guild); });
      for (const rights of ["member", "manager"] as const) {
        for (const guild of [OTHER, NOWHERE]) await refusedElsewhere(() => rank(host(b, page(b.bot, rights)), guild), `${rights}'s rank change for ${guild}`);
      }
      await assert.rejects(rank(host(b, page(b.bot, "owner")), NOWHERE), /acts only for servers the bot is added to/);
      assert.deepEqual(done, []);
      await rank(host(b, page(b.bot, "member")), GUILD);
      await rank(host(b, page(b.bot, "owner")), OTHER);
      assert.deepEqual(done, [GUILD, OTHER]);
    });
  }
});

test("8b. ctx.voice.list() from a page: manager and member rights see only the page's server's call; an owner's page call and other events see every call", async (t) => {
  const { Dispatcher } = await import("../src/app/dispatcher.ts");
  const calls = [{ guild: GUILD, channel: VOICE, speaks: true, since: 1 }, { guild: OTHER, channel: OTHER_VOICE, speaks: true, since: 2 }];
  const dispatcher = new Dispatcher({ db: { query: async () => ({ rows: [] }) }, voice: { list: async () => calls } } as unknown as ConstructorParameters<typeof Dispatcher>[0]);
  const listed = (b: Bot, event: BotEvent) => (dispatcher as unknown as { voiceHost(...args: unknown[]): { list(): Promise<typeof calls> } })
    .voiceHost(event, { listen: true }, host(b, event), () => {}, async () => {}).list();
  for (const b of [SHARED, OWN]) {
    await t.test(b.label, async () => {
      await reset();
      for (const rights of ["manager", "member"] as const) assert.deepEqual(await listed(b, page(b.bot, rights)), [calls[0]], rights);
      assert.deepEqual(await listed(b, page(b.bot, "owner")), calls, "owner");
      assert.deepEqual(await listed(b, message(b.bot)), calls, "another event");
    });
  }
});

test("9. rights are read at each call: changed after the host was made, the next call follows them", async (t) => {
  for (const b of [SHARED, OWN]) {
    await t.test(b.label, async () => {
      await reset();
      // The owner's at first, then a member's.
      const lowered = page(b.bot, "owner");
      const h = host(b, lowered);
      await reaches(() => h.send(OTHER_BOUND, "as the owner"), "owner's send", to("POST", `/channels/${OTHER_BOUND}/messages`));
      await reaches(() => h.listChannels(OTHER), "owner's listChannels", to("GET", `/guilds/${OTHER}/channels`));
      lowered.call.rights = "member";
      await refusedElsewhere(() => h.send(OTHER_BOUND, "as a member"), "lowered send", CHANNEL);
      await refusedElsewhere(() => h.listChannels(OTHER), "lowered listChannels");
      await refusedElsewhere(() => h.dm(BO, "hi"), "lowered dm", PAGE_DM_ELSEWHERE);
      await h.send(BOUND, "still in its own server");
      lowered.call.rights = "owner";
      await reaches(() => h.send(OTHER_BOUND, "the owner again"), "owner's send again", to("POST", `/channels/${OTHER_BOUND}/messages`));
      // A member's at first, then the owner's.
      const raised = page(b.bot, "manager");
      const h2 = host(b, raised);
      await refusedElsewhere(() => h2.kick(OTHER, BO, {}), "manager's kick");
      await refusedElsewhere(() => h2.editThread(OTHER_THREAD, { locked: true }), "manager's editThread", PAGE_CHANNEL_ELSEWHERE);
      raised.call.rights = "owner";
      await reaches(() => h2.kick(OTHER, BO, {}), "raised kick", to("DELETE", `/guilds/${OTHER}/members/${BO}`));
      await reaches(() => h2.editThread(OTHER_THREAD, { locked: true }), "raised editThread", to("PATCH", `/channels/${OTHER_THREAD}`));
    });
  }
});

test("10. cost: ids outside the page's server are read at most once by id per event, each read counted; the listing at most once per 5 s", async (t) => {
  const reads = (id: string) => fake.find("GET", `/channels/${id}`).length;
  for (const b of [SHARED, OWN]) {
    await t.test(`${b.label}: unlisted ids, over many calls and events: one read each per event, a 404 once a minute`, async () => {
      await reset();
      // Two of OTHER's channels the directory doesn't know; two made up (Discord says 404).
      const foreign = [snowflake(), snowflake()], madeUp = [snowflake(), snowflake()];
      for (const id of foreign) unknownInOther.add(id);
      for (const [n, rights] of (["member", "manager", "member"] as const).entries()) {
        const h = host(b, page(b.bot, rights));
        for (const id of [...foreign, ...madeUp]) {
          for (const run of [() => h.send(id, "hi"), () => h.getChannel(id), () => h.fetchMessages(id, {}), () => h.editThread(id, { archived: true }), () => h.requirePublicChannelCapability("history", id)]) {
            await assert.rejects(run(), { message: PAGE_CHANNEL_ELSEWHERE });
          }
        }
        assert.deepEqual(foreign.map(reads), [n + 1, n + 1], "another server's channel: read once in each event");
        assert.deepEqual(madeUp.map(reads), [1, 1], "a made-up id: read once, then remembered for a minute");
      }
      assert.equal(listingReads(), 1, "one listing read for the three events");
      const others = fake.requests.filter(r => r.method !== "GET" || !/^\/(channels\/\d+|guilds\/\d+\/(channels|threads\/active))$/.test(r.path));
      assert.deepEqual(others.map(said), [], "nothing but those reads");
    });

    await t.test(`${b.label}: each read by id is one of the event's actions, and the cap stops them`, async () => {
      await reset();
      const ids = [snowflake(), snowflake(), snowflake()];
      for (const id of ids) unknownInOther.add(id);
      const h = host(b, page(b.bot, "member"), { maxActionsPerEvent: 3 });
      // The listing's read is its first action; each id's read one more.
      for (const id of ids.slice(0, 2)) await assert.rejects(h.send(id, "hi"), { message: PAGE_CHANNEL_ELSEWHERE });
      await assert.rejects(h.send(ids[2]!, "hi"), /a handler can make at most 3 Discord actions per event/);
      assert.deepEqual(ids.map(reads), [1, 1, 0]);
      // What it read stays known for the event: a repeat costs nothing.
      await assert.rejects(h.send(ids[0]!, "hi"), { message: PAGE_CHANNEL_ELSEWHERE });
      assert.deepEqual(ids.map(reads), [1, 1, 0]);
    });

    await t.test(`${b.label}: a read by id needs the bot's action window under ${PAGE_LOOKUP_SHARE * 100}% full`, async () => {
      await reset();
      const limiter = new SendLimiter({ limit: 10 });
      const most = Math.floor(10 * PAGE_LOOKUP_SHARE);
      for (let i = 0; i < most - 1; i++) limiter.take(b.bot);
      const [first, second] = [snowflake(), snowflake()];
      unknownInOther.add(first!);
      unknownInOther.add(second!);
      const h = host(b, page(b.bot, "member"), { limiter });
      await assert.rejects(h.send(first!, "hi"), { message: PAGE_CHANNEL_ELSEWHERE });
      // That read took the window to half: the next waits for the bot's own events, whoever's page asks (another
      // viewer here, with room left in their own slice of the share).
      const other = host(b, page(b.bot, "member", { user: { id: ANA, name: "Ana" } }), { limiter });
      await assert.rejects(other.send(second!, "hi"), /slow down: the bot's own Discord actions come first/);
      assert.deepEqual([reads(first!), reads(second!)], [1, 0]);
      // A channel its listing has needs no read of its own.
      await h.requirePublicChannelCapability("history", UNLISTED);
      assert.equal(reads(UNLISTED), 0);
    });

    await t.test(`${b.label}: the listing is read again after 5 s for an id it lacks, kept 30 s for an id it has`, async () => {
      await reset();
      const realNow = Date.now;
      let skew = 0;
      Date.now = () => realNow() + skew;
      const NEW = "200000000000000009";
      // Its own client: the skewed clock stays out of the shared one's rate windows.
      const timed = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });
      try {
        const foreign = snowflake();
        unknownInOther.add(foreign);
        const member = () => host(b, page(b.bot, "member"), { rest: timed });
        await assert.rejects(member().send(foreign, "hi"), { message: PAGE_CHANNEL_ELSEWHERE });
        assert.deepEqual([listingReads(), reads(foreign)], [1, 1]);
        // Another event within 5 s reads no listing; a listed channel unknown to the directory costs its call's own read only.
        assert.equal((await member().getChannel(UNLISTED)).id, UNLISTED);
        assert.deepEqual([listingReads(), reads(UNLISTED)], [1, 1]);
        skew = 6_000;
        await member().getChannel(UNLISTED);
        assert.equal(listingReads(), 1, "an id the kept listing has: not read again");
        await assert.rejects(member().send(foreign, "hi"), { message: PAGE_CHANNEL_ELSEWHERE });
        assert.deepEqual([listingReads(), reads(foreign)], [2, 2], "an id it lacks, after 5 s: the listing read again, then the id");
        await assert.rejects(member().send(foreign, "hi"), { message: PAGE_CHANNEL_ELSEWHERE });
        assert.deepEqual([listingReads(), reads(foreign)], [2, 3], "within 5 s: the id alone");
        // A channel made in GUILD since: within the 5 s, one read of it; after, the listing has it.
        CHANNELS.set(NEW, { id: NEW, type: 0, guild_id: GUILD, name: "brand-new" });
        await member().requirePublicChannelCapability("history", NEW);
        assert.deepEqual([listingReads(), reads(NEW)], [2, 1]);
        skew = 12_000;
        await member().requirePublicChannelCapability("history", NEW);
        assert.deepEqual([listingReads(), reads(NEW)], [3, 1]);
        assert.equal((await member().getChannel(NEW)).id, NEW);
        assert.deepEqual([listingReads(), reads(NEW)], [3, 2], "getChannel's own read");
        // Past 30 s, an id it has is read again too.
        skew = 12_000 + 31_000;
        await member().getChannel(UNLISTED);
        assert.equal(listingReads(), 4);
      } finally {
        Date.now = realNow;
        CHANNELS.delete(NEW);
      }
    });

    await t.test(`${b.label}: an archived thread: one the gateway told of needs no read; one it didn't is read once for the whole call`, async () => {
      await reset();
      const threads = new ThreadMap();
      threads.observe("THREAD_UPDATE", CHANNELS.get(ARCHIVED));
      const h = host(b, page(b.bot, "member"), { threads });
      await h.requirePublicChannelCapability("history", ARCHIVED);
      assert.deepEqual(fake.requests.map(said).sort(), [...LISTING].sort());
      await h.fetchMessages(ARCHIVED, {});
      assert.equal(fake.find("GET", new RegExp(`^/channels/${ARCHIVED}/messages\\?`)).length, 1);
      fake.requests.length = 0;
      await host(b, page(b.bot, "member"), { threads }).requirePublicChannelCapability("history", UNSEEN_ARCHIVED);
      assert.deepEqual(fake.requests.map(said), [`GET /channels/${UNSEEN_ARCHIVED}`]);
      // A whole call on one the gateway didn't tell of: the check's read is the call's own thread check's too.
      const wholeCalls: Array<[string, (h: DiscordBotHost) => Promise<unknown>]> = [
        ["send", h => h.send(UNSEEN_ARCHIVED, "hi")], ["editThread", h => h.editThread(UNSEEN_ARCHIVED, { archived: false })], ["fetchMessages", h => h.fetchMessages(UNSEEN_ARCHIVED, {})],
      ];
      for (const [name, call] of wholeCalls) {
        fake.requests.length = 0;
        await call(host(b, page(b.bot, "member"), { threads: new ThreadMap() }));
        assert.equal(reads(UNSEEN_ARCHIVED), 1, `a member's ${name}`);
        if (b.kind === "own") continue;
        fake.requests.length = 0;
        await call(host(b, page(b.bot, "owner"), { threads: new ThreadMap() }));
        assert.equal(reads(UNSEEN_ARCHIVED), 1, `the owner's ${name}`);
      }
    });

    if (b.kind === "own") {
      await t.test(`${b.label}: a channel made since the listing, sent to twice in one event, is read once`, async () => {
        await reset();
        const NEW = "200000000000000010";
        try {
          await host(b, page(b.bot, "member")).requirePublicChannelCapability("history", BOUND);
          assert.equal(listingReads(), 1);
          CHANNELS.set(NEW, { id: NEW, type: 0, guild_id: GUILD, name: "newer" });
          // As the gateway tells the node's ThreadMap of every new channel (CHANNEL_CREATE).
          const threads = new ThreadMap();
          threads.observe("CHANNEL_CREATE", CHANNELS.get(NEW));
          const h = host(b, page(b.bot, "member"), { threads });
          await h.send(NEW, "one");
          await h.send(NEW, "two");
          assert.deepEqual([reads(NEW), fake.find("POST", `/channels/${NEW}/messages`).length, listingReads()], [1, 2, 1]);
        } finally {
          CHANNELS.delete(NEW);
        }
      });
    }

    await t.test(`${b.label}: a listing that fails, and one the action cap has no room for`, async () => {
      await reset();
      listingFails = true;
      await refusedElsewhere(() => host(b, page(b.bot, "member")).send(OTHER_THREAD, "hi"), "unreadable listing", PAGE_UNCHECKED);
      // Its other half (the open threads) may still be on its way.
      await until(() => fake.find("GET", `/guilds/${GUILD}/threads/active`).length === 1);
      listingFails = false;
      forgetServerListings();
      for (const cap of [0, 1]) {
        fake.requests.length = 0;
        const h = host(b, page(b.bot, "member"), { maxActionsPerEvent: cap });
        if (cap) await h.getServer(GUILD);
        await assert.rejects(h.send(OTHER_THREAD, "hi"), new RegExp(`a handler can make at most ${cap} Discord actions per event`));
        assert.deepEqual(fake.requests.map(said), cap ? [`GET /guilds/${GUILD}`] : [], "no listing read");
      }
    });

    await t.test(`${b.label}: a channel of the page's server the directory doesn't know works, with one read of its own`, async () => {
      await reset();
      const info = await host(b, page(b.bot, "member")).getChannel(UNLISTED);
      assert.deepEqual([info.id, info.guild], [UNLISTED, GUILD]);
      assert.equal(reads(UNLISTED), 1);
    });
  }
});

test("10b. lookupChannel remembers a 403 or 404 before charging it: a charge that throws still keeps the probe from going out again", async () => {
  const id = snowflake();
  await assert.rejects(lookupChannel(rest, "shared1", id, () => refusal => { if (refusal) throw new HostError("no room for it"); }), /no room for it/);
  await assert.rejects(lookupChannel(rest, "shared1", id, () => { throw new Error("asked for room again"); }), (e: unknown) => e instanceof DiscordApiError && e.status === 404);
  assert.equal(fake.find("GET", `/channels/${id}`).length, 1);
  // Room refused: nothing goes out.
  const other = snowflake();
  await assert.rejects(lookupChannel(rest, "shared1", other, () => { throw new HostError("slow down"); }), /slow down/);
  assert.equal(fake.find("GET", `/channels/${other}`).length, 0);
});

test("11. bound and made channels need no server lookup. An Activity's own channel still needs the bot.", async () => {
  const h = host(SHARED, page("shared1", "member"));
  await h.send(BOUND, "hi");
  await h.fetchMessages(BOUND, {});
  await h.edit(BOUND, SENT.shared1![BOUND]!, "edited");
  await h.react(BOUND, THEIRS, "👍");
  await h.pin(BOUND, THEIRS);
  await h.listPins(BOUND, {});
  await h.deleteMessage(BOUND, THEIRS_TOO, {});
  await h.requirePublicChannelCapability("history", BOUND);
  await h.getChannel(BOUND);
  await h.send(MADE, "in the channel it made");
  assert.ok(fake.find("POST", `/channels/${MADE}/messages`).length === 1);
  // getChannel returns what Discord says now: its one read is its own, not the check's; no listing was read.
  assert.deepEqual(fake.requests.filter(r => r.method === "GET" && /^\/channels\/\d+$/.test(r.path)).map(said), [`GET /channels/${BOUND}`]);
  assert.equal(listingReads(), 0);
  // Opening the Activity in a channel tells us its server. A message there still gets its event's own channel.
  fake.requests.length = 0;
  const activity = host(SHARED, page("shared1", "member", { channel: UNLISTED, surface: "activity", instance: "i-1" }));
  await assert.rejects(activity.send(UNLISTED, "hi"), /this bot isn't added to channel/);
  assert.deepEqual(fake.requests.filter(r => r.method === "POST"), []);
  assert.equal(listingReads(), 0);
  await activity.send(BOUND, "hi");
  await host(SHARED, { ...message("shared1"), channel: UNLISTED }).send(UNLISTED, "hi");
  assert.deepEqual(fake.requests.filter(r => r.method === "POST").map(said), [`POST /channels/${BOUND}/messages`, `POST /channels/${UNLISTED}/messages`]);
});

test("12. other events reach other servers as before: a message in GUILD sends, moderates and DMs in OTHER", async (t) => {
  for (const b of [SHARED, OWN]) {
    await t.test(b.label, async () => {
      await reset();
      await reaches(() => host(b, message(b.bot)).send(OTHER_BOUND, "hi"), "send", to("POST", `/channels/${OTHER_BOUND}/messages`));
      await reaches(() => host(b, message(b.bot)).listChannels(OTHER), "listChannels", to("GET", `/guilds/${OTHER}/channels`));
      await reaches(() => host(b, message(b.bot)).kick(OTHER, BO, {}), "kick", to("DELETE", `/guilds/${OTHER}/members/${BO}`));
      await reaches(() => host(b, message(b.bot)).editRole(OTHER_ROLE, { name: "Renamed" }), "editRole", to("PATCH", `/guilds/${OTHER}/roles/${OTHER_ROLE}`));
      await reaches(() => host(b, message(b.bot)).editThread(OTHER_THREAD, { archived: true }), "editThread", to("PATCH", `/channels/${OTHER_THREAD}`));
      await reaches(() => host(b, message(b.bot)).dm(BO, "hi"), "dm", to("GET", `/guilds/${OTHER}/members/${BO}`));
      await reaches(() => host(b, message(b.bot)).memberPermissions(GUILD, ANA, OTHER_THREAD).catch(() => null), "memberPermissions' channel", to("GET", `/channels/${OTHER_THREAD}`));
      await host(b, message(b.bot)).requirePublicCapability("moderation", OTHER);
      await host(b, message(b.bot)).requirePublicChannelCapability("history", OTHER_THREAD);
      assert.equal(listingReads(), 0, "no listing is read for other events");
    });
  }
});

test("12b. server commands and forms write only the page's server, even for owners; members and mismatched events are refused", async () => {
  for (const b of [SHARED, OWN]) {
    const writes: unknown[][] = [];
    const serverCommands = { replace: async (...args: unknown[]) => {
      writes.push(args);
      return { commands: [], forms: {} };
    } } as unknown as ServerCommands;
    for (const rights of ["owner", "manager", "member"] as const) {
      for (const guild of [GUILD, OTHER]) {
        const event = { ...page(b.bot, rights), guild };
        const h = host(b, event, { serverCommands });
        for (const method of ["setServerCommands", "setServerForms"] as const) {
          const value = method === "setServerCommands" ? [] : {};
          const before = writes.length;
          // Neither an extra server argument nor page args select where these methods write.
          event.args = { guild: OTHER };
          const save = () => Reflect.apply(h[method], h, [value, OTHER]);
          if (rights !== "member" && guild === GUILD) {
            await save();
            assert.deepEqual(writes.at(-1), [b.bot, GUILD, PAT, method === "setServerCommands" ? "commands" : "forms", value]);
            assert.equal(writes.length, before + 1);
          } else {
            await assert.rejects(save, { name: "HostError", message: serverCommandRefusal(method) });
            assert.equal(writes.length, before);
          }
        }
      }
    }
  }
  assert.deepEqual(fake.requests, [], "saving settings sends no message, DM, invite or moderation request");
});

/**
 * Every tool a bot's code reaches Discord or voice through (src/runtime/run.ts TOOL_NAMES), and the test above that
 * shows a member's or admin's page call can't take it outside its server; or why it reaches no server.
 */
const COVERAGE: Record<string, string> = {
  discord_set_server_commands: "12b: setServerCommands; owner and manager methods write only call.guild.id, members refused",
  discord_set_server_forms: "12b: setServerForms; owner and manager methods write only call.guild.id, members refused",
  discord_send: "2, 3, 5, 6, 9, 10, 11: send", discord_edit: "4, 5: edit", discord_delete_message: "4: delete (its own)",
  discord_delete_any_message: "4: deleteMessage", discord_delete_messages: "4: deleteMessages", discord_dm: "7: dm", discord_react: "4, 5: react",
  discord_create_thread: "2: createThread", discord_create_channel: "1: createChannel; 2b: its category", discord_add_member: "3: addMember",
  discord_remove_member: "3: removeMember", discord_edit_thread: "3, 9, 10: editThread", discord_delete_channel: "3, 6: deleteChannel",
  discord_get_channel: "2, 3, 10: getChannel", discord_edit_channel: "2, 6: editChannel; 2b: its category",
  discord_channel_everyone: "2: lockChannel, hideChannel (one #everyone with unlock and unhide)", discord_clone_channel: "2: cloneChannel",
  discord_fetch_messages: "2, 3, 5, 10: fetchMessages", discord_set_permissions: "2, 6: setPermissions", discord_kick: "1, 1b, 9: kick",
  discord_ban: "1: ban", discord_unban: "1: unban", discord_timeout: "1: timeout", discord_set_nickname: "1: setNickname",
  discord_add_role: "1: addRole", discord_remove_role: "1: removeRole", discord_create_role: "1: createRole", discord_edit_role: "6: editRole",
  discord_delete_role: "6: deleteRole", discord_list_roles: "1, 1b: listRoles", discord_bot_role: "1: botRole", discord_fetch_member: "1, 1b: fetchMember",
  discord_member_permissions: "1: memberPermissions; 2b: its channel", discord_list_channels: "1, 1b, 9: listChannels", discord_get_server: "1, 1b: getServer",
  discord_list_members: "1: listMembers", discord_get_presence: "1: getPresence", discord_list_invites: "1: listInvites", discord_fetch_audit_log: "1: fetchAuditLog",
  discord_authorize_link: "no server: the own app's Discord authorize link, made without asking Discord anything",
  discord_add_to_server: "1: addToServer", discord_leave_server: "1, 1b: leaveServer", discord_move_member: "1: moveMember (a disconnect); 2b: its channel",
  discord_get_role: "1: getRole", discord_pin: "4: pin", discord_unpin: "4: unpin", discord_list_pins: "4: listPins", discord_list_emojis: "1: listEmojis",
  discord_create_emoji: "1: createEmoji", discord_delete_emoji: "6: deleteEmoji", discord_list_stickers: "1: listStickers", discord_create_sticker: "1: createSticker",
  discord_delete_sticker: "6: deleteSticker", discord_list_events: "1, 1b: listScheduledEvents", discord_create_event: "1: createScheduledEvent; 2b: its channel",
  discord_edit_event: "6: editScheduledEvent; 2b: its channel", discord_delete_event: "6: deleteScheduledEvent",
  // The dispatcher's voice host (src/app/dispatcher.ts voiceHost) checks each through these host calls.
  voice_join: "8: requirePublicChannelCapability(listen, speak, recordVoice) on the channel", voice_channel_of: "8: requirePublicCapability(listen, guild)",
  voice_leave: "8: requirePublicCapability(listen, guild)", voice_stop: "8: requirePublicCapability(listen, guild)",
  voice_list: "8: requirePublicGuild on each call's server (another server's calls are left out)",
  voice_say: "8: requirePublicCapability(speak, guild)", voice_prompt: "8: requirePublicCapability(speak, guild)",
  voice_play: "8: requirePublicCapability(playAudio, guild)", voice_audio: "8: requirePublicCapability(playAudio, guild)",
  voice_record_start: "8: requirePublicCapability(recordVoice, guild)", voice_record_stop: "8: requirePublicCapability(recordVoice, guild)",
  voice_record_get: "8: requirePublicCapability(recordVoice, the recording's server)", voice_record_delete: "8: requirePublicCapability(recordVoice, the recording's server)",
};

test("13. every discord_ and voice_ tool is classified here, so a new one can't reach another server from a page unnoticed", () => {
  const tools: string[] = TOOL_NAMES.filter(name => /^(discord|voice)_/.test(name) && name !== "voice_removed");
  const unclassified = tools.filter(name => !(name in COVERAGE));
  assert.deepEqual(unclassified, [], `Not classified: ${unclassified.join(", ")}. A page call made with a server admin's or member's rights must reach ` +
    "only its own server (call.guild.id). For each new tool, add a case to the matching test in tests/page-discord-scope.test.ts (refused with " +
    "PAGE_ELSEWHERE or PAGE_CHANNEL_ELSEWHERE for a member outside the page's server, working inside it, reaching other servers for the owner), " +
    "then name the tool and that test in COVERAGE; a tool that reaches no server gets \"no server: <why>\".");
  const gone = Object.keys(COVERAGE).filter(name => !tools.includes(name));
  assert.deepEqual(gone, [], `In COVERAGE but no longer in TOOL_NAMES (src/runtime/run.ts): ${gone.join(", ")}. Take them out of COVERAGE.`);
});

test("14. a page call takes the bot's other caps (DMs, moderation and roles) only up to half, never waiting: past it the busy refusal at once, and the bot's own events keep the other half", async (t) => {
  // A shared-app bot of its own here, so the DMs earlier tests sent don't count toward its hour on Camel's app.
  await directory.upsertBot({ id: "caps1", name: "caps" });
  await directory.recordChoice("caps1", ANA, Date.now());
  await directory.bind("caps1", GUILD, [BOUND]);
  const CAPS: Bot = { kind: "shared", label: "a shared-app bot", bot: "caps1", options: {} };
  for (const b of [CAPS, OWN]) {
    await t.test(b.label, async () => {
      await reset();
      // The node's DM rate (10 a minute) and a moderation rate of 10 a minute, shared by the bot's page calls and its own events.
      const dms = dmLimiter(), roles = new SendLimiter({ limit: 10, windowMs: 60_000, what: "moderation and role actions" });
      const caps = { dmLimiter: dms, moderationLimiter: roles };
      const halfDms = Math.floor(dms.limit * PAGE_LOOKUP_SHARE), halfRoles = Math.floor(roles.limit * PAGE_LOOKUP_SHARE);
      // A member pressing a DM button and a role button over and over: each press a page call of its own, with the
      // share every page call's host gets and a page call's 30 s, which a wait for room would use.
      const press = () => host(b, page(b.bot, "member"), { ...caps, share: { most: 500, name: "page_actions" }, deadline: Date.now() + 30_000 });
      for (let i = 0; i < halfDms; i++) assert.ok((await press().dm(ANA, "hi")).id, `page DM ${i + 1}`);
      for (let i = 0; i < halfRoles; i++) await press().addRole(GUILD, ANA, ROLE, {});
      // Past half: the busy refusal, at once (no wait for the minute), with nothing sent.
      for (const [label, past] of [["a DM", (h: DiscordBotHost) => h.dm(ANA, "hi")], ["a role", (h: DiscordBotHost) => h.addRole(GUILD, ANA, ROLE, {})]] as const) {
        fake.requests.length = 0;
        const h = press(), started = Date.now();
        await assert.rejects(past(h), /slow down: the bot's own Discord actions come first/, label);
        assert.ok(Date.now() - started < 1_000, `${label}: refused at once, not after waiting ${Date.now() - started} ms`);
        assert.equal(h.pastShare, true, label);
        assert.deepEqual(fake.requests.filter(r => r.method !== "GET").map(said), [], `${label}: nothing sent`);
      }
      // The bot's own events: the other half, all of it, none refused (with no time to wait, a shortfall would be).
      for (let i = 0; i < dms.limit - halfDms; i++) assert.ok((await host(b, message(b.bot), caps).dm(ANA, "hi")).id, `own DM ${i + 1}`);
      for (let i = 0; i < roles.limit - halfRoles; i++) await host(b, message(b.bot), caps).addRole(GUILD, ANA, ROLE, {});
      // And that was each whole rate.
      assert.deepEqual([dms.tryTake(b.bot), roles.tryTake(b.bot)], [false, false]);
    });
  }
});

test("14b. the same for creates, deletes of others' messages and people added to servers: half each to page calls, refused at once past it, the other half the bot's own", async (t) => {
  await directory.upsertBot({ id: "caps1", name: "caps" });
  await directory.bind("caps1", GUILD, [BOUND]);
  const CAPS: Bot = { kind: "shared", label: "a shared-app bot", bot: "caps1", options: {} };
  for (const b of [CAPS, OWN]) {
    await t.test(b.label, async () => {
      await reset();
      let made = 0;
      // Each cap at 4 per its window, shared by the bot's page calls and its own events: 2 for pages. Joins are an own
      // app's only.
      const kinds: Array<{ what: string; windowMs: number; options: (cap: SendLimiter) => Partial<DiscordHostOptions>; act: (h: DiscordBotHost) => Promise<unknown> }> = [
        { what: "a create", windowMs: 20_000, options: cap => ({ createLimiter: cap }), act: h => h.createChannel({ name: `made-${++made}`, guild: GUILD }) },
        { what: "a delete", windowMs: 60_000, options: cap => ({ deleteLimiter: cap }), act: h => h.deleteMessage(BOUND, THEIRS, {}) },
        ...(b.kind === "own" ? [{ what: "a join", windowMs: 60_000, options: (cap: SendLimiter) => ({ joinLimiter: cap }), act: (h: DiscordBotHost) => h.addToServer(GUILD, ANA) }] : []),
      ];
      for (const kind of kinds) {
        const cap = new SendLimiter({ limit: 4, windowMs: kind.windowMs, what: kind.what });
        const half = Math.floor(cap.limit * PAGE_LOOKUP_SHARE);
        // A member's presses, each a page call with every page call's share and its 30 s, which a wait for room would use.
        const press = () => host(b, page(b.bot, "member"), { ...kind.options(cap), share: { most: 500, name: "page_actions" }, deadline: Date.now() + 30_000 });
        for (let i = 0; i < half; i++) await kind.act(press());
        fake.requests.length = 0;
        const h = press(), started = Date.now();
        await assert.rejects(kind.act(h), { message: PAGE_BUSY }, kind.what);
        assert.ok(Date.now() - started < 1_000, `${kind.what}: refused at once, not after waiting ${Date.now() - started} ms`);
        assert.equal(h.pastShare, true, kind.what);
        assert.deepEqual(fake.requests.filter(r => r.method !== "GET").map(said), [], `${kind.what}: nothing sent`);
        // The bot's own events: the other half, none refused (with no time to wait, a shortfall would be).
        for (let i = 0; i < cap.limit - half; i++) await kind.act(host(b, message(b.bot), kind.options(cap)));
        assert.equal(cap.tryTake(b.bot), false, `${kind.what}: that was the whole rate`);
      }
    });
  }
});

test("15. a busy page call knows how long until there is room again (busyMs): its viewer's slice's oldest slot, or the share's, ageing out of the 10 s window", async () => {
  await reset();
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  // Its own client: the moved clock stays out of the shared one's rate windows.
  const timed = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });
  try {
    // A window of 12 per 10 s: pages' share 6, a viewer's slice 2.
    const limiter = new SendLimiter({ limit: 12 });
    const viewer = (id: string) => host(SHARED, page(SHARED.bot, "member", { user: { id, name: "Viewer" } }), { rest: timed, limiter, share: { most: 6, name: "page_actions" } });
    const near = (got: number | null, want: number) => assert.ok(got !== null && Math.abs(got - want) < 500, `${got} ms, not about ${want}`);
    // Pat at 0 s and 3 s: his slice. At 4 s his next waits for his first slot, taken at 0 s, to age out at 10 s.
    await viewer(PAT).listRoles(GUILD);
    skew = 3_000;
    await viewer(PAT).listRoles(GUILD);
    skew = 4_000;
    const pat = viewer(PAT);
    await assert.rejects(pat.listRoles(GUILD), { message: PAGE_BUSY });
    near(pat.busyMs, 6_000);
    // Ana and Cy fill the share at 5 s. At 6 s a new viewer's slice has room, the share none: Pat's 0 s slot again, in 4 s.
    skew = 5_000;
    for (const id of [ANA, ANA, "300000000000000004", "300000000000000004"]) await viewer(id).listRoles(GUILD);
    skew = 6_000;
    const late = viewer("300000000000000005");
    await assert.rejects(late.listRoles(GUILD), { message: PAGE_BUSY });
    near(late.busyMs, 4_000);
    // A host that was never refused has none.
    assert.equal(viewer(ANA).busyMs, null);
  } finally { Date.now = realNow; }
});
