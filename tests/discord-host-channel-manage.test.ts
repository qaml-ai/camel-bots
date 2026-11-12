// ctx.discord on any channel in the bot's servers (src/discord/host.ts, the manifest's `manageChannels`): reading a
// channel's settings, editing it, @everyone's permissions (lock, hide, setPermissions), copying it and deleting it. Only
// in the bot's servers; the app keeps its own way in; the audit log's reason, the ledger and its logs; Discord's
// refusals said plainly; and a channel the bot made stays its own with `channels` alone. Discord faked at its HTTP boundary.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { BotEvent, MessageEvent } from "../src/types.ts";
import { DESTRUCTIVE } from "../src/discord/breaker.ts";
import { SAFETY_DEFAULTS } from "../src/shared/safety-limits.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, HostError, SendLimiter, createLimiter } from "../src/discord/host.ts";
import { BOT_PERMISSIONS, MANAGE_CHANNEL_PERMISSIONS, botPermissions } from "../src/discord/install.ts";
import { LOCK_BITS, checkChannelEdit } from "../src/discord/manage.ts";
import { Permissions } from "../src/discord/api.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { forgetRefusedLookups } from "../src/discord/channel-lookups.ts";
import { FakeRest, snowflake, type RecordedRequest } from "./discord/fakes.ts";

const APP = "500000000000000001";
const ME = "500000000000000009";
const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const BOUND = "200000000000000001";
const GENERAL = "200000000000000002";
const CATEGORY = "200000000000000004";
const FOREIGN = "200000000000000005";
const THREAD = "200000000000000006";
const RULES = "200000000000000007";
const STAFF = "400000000000000001";
const BOT_ROLE = "400000000000000002";
const ANA = "300000000000000001";
const SEND = Permissions.SEND_MESSAGES, VIEW = Permissions.VIEW_CHANNEL, REACT = Permissions.ADD_REACTIONS;

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });

type Overwrite = { id: string; type: number; allow: string; deny: string };
type Channel = { id: string; type: number; guild_id: string; name: string; parent_id?: string | null; topic?: string | null; rate_limit_per_user?: number; nsfw?: boolean; position?: number; permission_overwrites: Overwrite[] };
let channels: Map<string, Channel>;
let override: ((req: RecordedRequest) => ReturnType<typeof fake.handler>) | null;

beforeEach(() => {
  // A channel a test deleted comes back in the next: Discord's ids never do, so its 404 is remembered (channel-lookups.ts).
  forgetRefusedLookups();
  fake.requests.length = 0;
  override = null;
  channels = new Map<string, Channel>([
    [BOUND, { id: BOUND, type: 0, guild_id: GUILD, name: "chat", parent_id: CATEGORY, topic: "talk", rate_limit_per_user: 0, nsfw: false, position: 2,
      permission_overwrites: [{ id: GUILD, type: 0, allow: String(REACT), deny: "0" }, { id: STAFF, type: 0, allow: String(SEND), deny: "0" }] }],
    [GENERAL, { id: GENERAL, type: 0, guild_id: GUILD, name: "general", permission_overwrites: [] }],
    [CATEGORY, { id: CATEGORY, type: 4, guild_id: GUILD, name: "Text", permission_overwrites: [] }],
    [FOREIGN, { id: FOREIGN, type: 0, guild_id: OTHER_GUILD, name: "elsewhere", permission_overwrites: [] }],
    [THREAD, { id: THREAD, type: 11, guild_id: GUILD, name: "a thread", parent_id: BOUND, permission_overwrites: [] }],
    [RULES, { id: RULES, type: 0, guild_id: GUILD, name: "rules", permission_overwrites: [] }],
  ]);
  fake.handler = (req) => {
    const out = override?.(req);
    if (out) return out;
    const path = req.path.split("?")[0]!;
    if (req.method === "GET" && path === "/users/@me") return { body: { id: ME, username: "camel", bot: true } };
    let m = /^\/channels\/(\d+)$/.exec(path);
    if (m) {
      const channel = channels.get(m[1]!);
      if (!channel) return { status: 404, body: { code: 10003, message: "Unknown Channel" } };
      if (req.method === "GET") return { body: channel };
      if (req.method === "PATCH") return { body: Object.assign(channel, req.body) };
      if (m[1] === RULES) return { status: 400, body: { code: 50074, message: "Cannot delete a channel required for Community Servers" } };
      channels.delete(m[1]!);
      return { body: channel };
    }
    if ((m = /^\/channels\/(\d+)\/permissions\/(\d+)$/.exec(path))) {
      const channel = channels.get(m[1]!)!;
      channel.permission_overwrites = channel.permission_overwrites.filter((o) => o.id !== m![2]);
      if (req.method === "PUT") channel.permission_overwrites.push({ id: m[2]!, ...req.body });
      return { status: 204 };
    }
    if ((m = /^\/guilds\/(\d+)\/channels$/.exec(path))) {
      if (req.method === "GET") return { body: [...channels.values()].filter((c) => c.guild_id === m![1]) };
      const id = fake.nextId();
      channels.set(id, { id, guild_id: m[1]!, ...req.body });
      return { body: { id } };
    }
    if ((m = /^\/guilds\/\d+\/roles\/(\d+)$/.exec(path))) return { body: { id: m[1], managed: m[1] === BOT_ROLE } };
    return undefined;
  };
});

const directory = new MemoryBotDirectory();
await directory.upsertBot({ id: "nuke1", name: "nuke" });
await directory.bind("nuke1", GUILD, [BOUND, GENERAL]);

const messageEvent = (fields: Partial<MessageEvent> = {}): MessageEvent => ({
  kind: "message", bot: "nuke1", guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(),
  message: { id: snowflake(), content: "/nuke", mentionsBot: true }, ...fields,
});
const manage = { manageChannels: true };
const host = (event: BotEvent = messageEvent(), options: { capabilities?: Record<string, boolean>; logs?: string[]; moderation?: SendLimiter } = {}) =>
  new DiscordBotHost({
    rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event, maxActionsPerEvent: 100,
    capabilities: options.capabilities ?? manage, createLimiter: createLimiter(), moderationLimiter: options.moderation ?? new SendLimiter({ limit: 1000, windowMs: 60_000 }),
    threads: new ThreadMap(), ...(options.logs ? { log: (message: string) => options.logs!.push(message) } : {}),
  });
const refused = (pattern: RegExp) => (e: unknown) => e instanceof HostError && pattern.test(e.message);
const writes = () => fake.requests.filter((r) => r.method !== "GET");
const reason = (r: RecordedRequest) => decodeURIComponent(String(r.headers["x-audit-log-reason"]));
const overwrite = (channel: string, id: string) => channels.get(channel)!.permission_overwrites.find((o) => o.id === id);

test("without `manageChannels`, a channel the bot didn't make is refused before Discord hears of it", async () => {
  const plain = host(messageEvent(), { capabilities: { channels: true, roles: true } });
  await assert.rejects(plain.editChannel(BOUND, { slowmode: 5 }), refused(/editChannel needs `manageChannels: true` in the bot's manifest/));
  await assert.rejects(plain.lockChannel(BOUND), refused(/lockChannel needs `manageChannels: true`/));
  await assert.rejects(plain.hideChannel(GENERAL), refused(/hideChannel needs `manageChannels: true`/));
  await assert.rejects(plain.cloneChannel(BOUND), refused(/cloneChannel needs `manageChannels: true`/));
  await assert.rejects(plain.deleteChannel(BOUND), refused(/a channel the bot made \(createChannel\); any channel in its servers needs `manageChannels: true`/));
  await assert.rejects(plain.setPermissions(BOUND, { role: STAFF }, { allow: ["view"] }), refused(/takes a channel the bot made/));
  await assert.rejects(host(messageEvent(), { capabilities: {} }).getChannel(BOUND), refused(/getChannel needs `channels: true` or `manageChannels: true`/));
  assert.equal(writes().length, 0);
});

test("getChannel: a channel's settings and overwrites, by the names a bot sets; only in the bot's servers", async () => {
  assert.deepEqual(await host(messageEvent(), { capabilities: { channels: true } }).getChannel(BOUND), {
    id: BOUND, guild: GUILD, name: "chat", type: "text", topic: "talk", category: CATEGORY, slowmode: 0, nsfw: false, position: 2,
    overwrites: [{ role: GUILD, allow: ["react"], deny: [] }, { role: STAFF, allow: ["send"], deny: [] }],
  });
  assert.equal((await host().getChannel(THREAD)).type, "thread");
  await assert.rejects(host().getChannel(FOREIGN), refused(/a channel in a server the bot is added to/));
  await assert.rejects(host().getChannel("200000000000000099"), refused(/doesn't exist any more/));
});

test("editChannel: name, topic, slowmode, nsfw, category and position, with the reason in the audit log, the ledger and its logs", async () => {
  const logs: string[] = [];
  await host(messageEvent(), { logs }).editChannel(GENERAL, { name: "lobby", topic: null, slowmode: 30, nsfw: true, category: CATEGORY, position: 1 }, { reason: "raid" });
  const [patch] = fake.find("PATCH", `/channels/${GENERAL}`);
  assert.deepEqual(patch!.body, { name: "lobby", topic: null, rate_limit_per_user: 30, nsfw: true, parent_id: CATEGORY, position: 1 });
  assert.equal(reason(patch!), "camel bot nuke (nuke1): raid");
  assert.deepEqual(logs, [`edited channel ${GENERAL} (name, topic, slowmode, nsfw, category, position) (reason: raid)`]);
  assert.deepEqual([...directory.actions.get("nuke1")!.values()].slice(-1).map((a) => [a.action, a.target, a.reason, a.done]), [["editChannel", GENERAL, "raid", true]]);
  await assert.rejects(host().editChannel(GENERAL, { slowmode: 21_601 }), refused(/slowmode must be 0-21600 seconds/));
  await assert.rejects(host().editChannel(GENERAL, {}), refused(/editChannel takes name, topic, slowmode/));
  await assert.rejects(host().editChannel(GENERAL, { archived: true } as never), refused(/not archived/));
  await assert.rejects(host().editChannel(GENERAL, { category: GENERAL }), refused(/category must be a category of that server/));
  await assert.rejects(host().editChannel(THREAD, { name: "x" }), refused(/not a thread/));
  await assert.rejects(host().editChannel(FOREIGN, { name: "x" }), refused(/in a server the bot is added to/));
  assert.deepEqual(checkChannelEdit({ topic: "" }), { topic: null });
});

test("Discord's 2-renames-per-10-minutes limit is said with the wait, not waited out", async () => {
  override = (req) => (req.method === "PATCH" ? { status: 429, headers: { "retry-after": "321" }, body: { message: "You are being rate limited.", retry_after: 321, global: false } } : undefined);
  await assert.rejects(host().editChannel(GENERAL, { name: "again" }), refused(/twice every 10 minutes: try again in 321 s/));
  assert.equal(fake.find("PATCH", `/channels/${GENERAL}`).length, 1);
});

test("lock and hide: @everyone's posting or seeing denied, its other permissions kept, and the app keeps its own way in", async () => {
  const logs: string[] = [];
  await host(messageEvent(), { logs }).lockChannel(BOUND, { reason: "raid" });
  assert.deepEqual(overwrite(BOUND, GUILD), { id: GUILD, type: 0, allow: String(REACT), deny: String(LOCK_BITS) });
  const self = BigInt(overwrite(BOUND, ME)!.allow);
  assert.ok((self & (VIEW | SEND)) === (VIEW | SEND), "the bot still sees and posts");
  // Staff's own allow is untouched: they still post.
  assert.deepEqual(overwrite(BOUND, STAFF), { id: STAFF, type: 0, allow: String(SEND), deny: "0" });
  assert.ok(fake.find("PUT", `/channels/${BOUND}/permissions/${GUILD}`).every((r) => reason(r) === "camel bot nuke (nuke1): raid"));
  await host(messageEvent(), { logs }).lockChannel(BOUND);
  assert.equal(fake.find("PUT", `/channels/${BOUND}/permissions/${ME}`).length, 1, "its own overwrite once");
  await host(messageEvent(), { logs }).unlockChannel(BOUND);
  assert.deepEqual(overwrite(BOUND, GUILD), { id: GUILD, type: 0, allow: String(REACT), deny: "0" });
  // Hiding a channel with no @everyone overwrite, and showing it again, leaves none.
  await host(messageEvent(), { logs }).hideChannel(GENERAL);
  assert.deepEqual(overwrite(GENERAL, GUILD), { id: GUILD, type: 0, allow: "0", deny: String(VIEW) });
  await host(messageEvent(), { logs }).unhideChannel(GENERAL);
  assert.equal(overwrite(GENERAL, GUILD), undefined);
  assert.deepEqual(logs, [`locked channel ${BOUND} (reason: raid)`, `locked channel ${BOUND}`, `unlocked channel ${BOUND}`, `hid channel ${GENERAL}`, `unhid channel ${GENERAL}`]);
  assert.deepEqual([...directory.actions.get("nuke1")!.values()].slice(-5).map((a) => a.action), ["lockChannel", "lockChannel", "unlockChannel", "hideChannel", "unhideChannel"]);
  await assert.rejects(host().lockChannel(FOREIGN), refused(/in a server the bot is added to/));
});

test("setPermissions with manageChannels: any channel in its servers, @everyone's too; never a bot role or the app; 50013 explained", async () => {
  const h = host();
  await h.setPermissions(GENERAL, { role: GUILD }, { deny: ["send"] }, { reason: "announcements only" });
  assert.deepEqual(overwrite(GENERAL, GUILD), { id: GUILD, type: 0, allow: "0", deny: String(SEND) });
  assert.equal(reason(fake.find("PUT", `/channels/${GENERAL}/permissions/${GUILD}`)[0]!), "camel bot nuke (nuke1): announcements only");
  await h.setPermissions(GENERAL, { user: ANA }, { allow: ["send"] });
  await h.setPermissions(GENERAL, { user: ANA }, null);
  assert.equal(overwrite(GENERAL, ANA), undefined);
  await assert.rejects(h.setPermissions(GENERAL, { role: BOT_ROLE }, { allow: ["view"] }), refused(/belongs to a bot or an integration/));
  await assert.rejects(h.setPermissions(GENERAL, { user: ME }, { allow: ["view"] }), refused(/its app's own permissions/));
  await assert.rejects(h.setPermissions(FOREIGN, { role: STAFF }, { allow: ["view"] }), refused(/in a server the bot is added to/));
  await assert.rejects(h.setPermissions(GENERAL, { role: STAFF }, { allow: ["manageRoles" as never] }), refused(/allow must be a list of/));
  override = (req) => (req.method === "PUT" ? { status: 403, body: { code: 50013, message: "Missing Permissions" } } : undefined);
  await assert.rejects(h.setPermissions(GENERAL, { role: STAFF }, { allow: ["mentionEveryone"] }), (e: unknown) => e instanceof HostError
    && /can allow or deny only the permissions it has itself/.test(e.message) && e.message.includes(`permissions=${botPermissions(manage)}`));
});

test("cloneChannel: a copy with its settings and permissions; a copy of a bound channel is bound too; a retry gets the same copy", async () => {
  const logs: string[] = [];
  const event = messageEvent({ delivery: "shared:MESSAGE_CREATE:900000000000000701" });
  const { id } = await host(event, { logs }).cloneChannel(BOUND, { reason: "nuke" });
  const [post] = fake.find("POST", `/guilds/${GUILD}/channels`);
  assert.deepEqual(post!.body, {
    name: "chat", type: 0, topic: "talk", nsfw: false, rate_limit_per_user: 0, position: 2, parent_id: CATEGORY,
    permission_overwrites: [{ id: GUILD, type: 0, allow: String(REACT), deny: "0" }, { id: STAFF, type: 0, allow: String(SEND), deny: "0" }],
  });
  assert.equal(reason(post!), "camel bot nuke (nuke1): nuke");
  assert.deepEqual(await directory.channels("nuke1", GUILD), [BOUND, GENERAL, id]);
  assert.deepEqual(logs, [`copied channel ${BOUND} as ${id} “chat” in server ${GUILD} (reason: nuke)`]);
  assert.deepEqual(await host(event).cloneChannel(BOUND, { reason: "nuke" }), { id });
  assert.equal(fake.find("POST", `/guilds/${GUILD}/channels`).length, 1);
  // The copy is the bot's own: it can delete it with `channels` alone.
  await host(messageEvent(), { capabilities: { channels: true } }).deleteChannel(id);
  const named = await host().cloneChannel(GENERAL, { name: "fresh" });
  assert.equal(channels.get(named.id)!.name, "fresh");
  await assert.rejects(host().cloneChannel(THREAD), refused(/not a thread/));
  await directory.bind("nuke1", GUILD, [BOUND, GENERAL]);
});

test("deleteChannel with manageChannels: any channel in its servers, a bound one unbound; Discord's refusals said; gone is as good", async () => {
  const logs: string[] = [];
  await host(messageEvent(), { logs }).deleteChannel(GENERAL, { reason: "nuke" });
  const [call] = fake.find("DELETE", `/channels/${GENERAL}`);
  assert.equal(reason(call!), "camel bot nuke (nuke1): nuke");
  assert.deepEqual(await directory.channels("nuke1", GUILD), [BOUND]);
  assert.deepEqual(logs, [`deleted channel ${GENERAL} #general in server ${GUILD} (reason: nuke)`]);
  assert.deepEqual([...directory.actions.get("nuke1")!.values()].slice(-1).map((a) => [a.action, a.target, a.done]), [["deleteChannel", GENERAL, true]]);
  await assert.rejects(host().deleteChannel(GENERAL), refused(/doesn't exist any more/));
  await assert.rejects(host().deleteChannel(RULES), refused(/Community server requires/));
  await assert.rejects(host().deleteChannel(FOREIGN), refused(/in a server the bot is added to/));
  // Its last channel there stays bound (an empty binding would take the bot out of the server).
  await host().deleteChannel(BOUND);
  assert.deepEqual(await directory.channels("nuke1", GUILD), [BOUND]);
  await directory.bind("nuke1", GUILD, [BOUND, GENERAL]);
});

test("the moderation breaker: more than 5 channels the bot didn't make, deleted in 10 minutes, stops its destructive actions; its own channels and the rest go on", async () => {
  await directory.upsertBot({ id: "wipe1", name: "wipe" });
  await directory.bind("wipe1", GUILD, [BOUND]);
  const h = (capabilities: Record<string, boolean> = { manageChannels: true, channels: true, roles: true }) => host(messageEvent({ bot: "wipe1" }), { capabilities });
  const server = Array.from({ length: 7 }, (_, n) => {
    const id = snowflake();
    channels.set(id, { id, guild_id: GUILD, type: 0, name: `room-${n}`, permission_overwrites: [] });
    return id;
  });
  // Channels it made are its own to delete, however many (a ticket bot's): not counted.
  for (let n = 0; n < 8; n++) await h().deleteChannel((await h().createChannel({ name: `ticket-${n}` })).id);
  assert.equal(await directory.destroyed("wipe1", ["deleteChannel"], 600_000), 0);
  // Five of the server's: the limit. One already gone isn't counted.
  for (const id of server.slice(0, 5)) await h().deleteChannel(id, { reason: "cleanup" });
  await assert.rejects(h().deleteChannel(server[0]!), refused(/doesn't exist any more/));
  assert.equal(await directory.destroyed("wipe1", ["deleteChannel"], 600_000), 5);
  assert.equal(await directory.breaker("wipe1"), null);
  // The sixth trips it, and stays.
  const stopped = refused(/^camel bots stopped this bot's bans and kicks, deletes of channels, deletes of roles, deletes of emojis and stickers, deletes of scheduled events, deletes of other people's messages, adding people to servers, moving and disconnecting members in voice, Roblox rank changes and ER:LC bans, kicks and unbans for 30 more min .*: more than 5 channels deleted in 10 minutes/);
  await assert.rejects(h().deleteChannel(server[5]!), stopped);
  await assert.rejects(h().deleteChannel(server[6]!), stopped);
  assert.ok(channels.has(server[5]!) && channels.has(server[6]!));
  assert.deepEqual([(await directory.breaker("wipe1"))?.kind, (await directory.breaker("wipe1"))?.count], ["channels", 6]);
  // Locking, hiding, copying and editing aren't destructive; nor is deleting its own.
  await h().lockChannel(server[5]!);
  await h().hideChannel(server[6]!);
  await h().editChannel(server[5]!, { slowmode: 30 });
  const copy = await h().cloneChannel(server[5]!);
  await h().deleteChannel(copy.id);
  assert.equal(channels.has(copy.id), false);
  assert.deepEqual(["deleteChannel", "cloneChannel", "lockChannel", "hideChannel", "editChannel", "setPermissions"].map((action) => DESTRUCTIVE[action]), ["channels", undefined, undefined, undefined, undefined, undefined]);
});

test("an anti-raid bot whose owner raised its channels limit (Settings → Safety limits) deletes a raid's channels past 5, to its own limit", async () => {
  await directory.upsertBot({ id: "guard1", name: "guard" });
  await directory.bind("guard1", GUILD, [BOUND]);
  directory.safety.set("guard1", { ...SAFETY_DEFAULTS, breaker: { ...SAFETY_DEFAULTS.breaker, channels: 10 } });
  const h = () => host(messageEvent({ bot: "guard1" }), { capabilities: { manageChannels: true, channels: true } });
  const raid = Array.from({ length: 11 }, (_, n) => {
    const id = snowflake();
    channels.set(id, { id, guild_id: GUILD, type: 0, name: `raid-${n}`, permission_overwrites: [] });
    return id;
  });
  for (const id of raid.slice(0, 10)) await h().deleteChannel(id, { reason: "raid cleanup" });
  assert.equal(await directory.breaker("guard1"), null);
  // Its own limit still stops it.
  await assert.rejects(h().deleteChannel(raid[10]!), refused(/more than 10 channels deleted in 10 minutes/));
  assert.ok(channels.has(raid[10]!));
});

test("rates: channel changes count with moderation's 30 a minute", async () => {
  const limiter = new SendLimiter({ limit: 2, windowMs: 60_000, what: "moderation and role actions" });
  await host(messageEvent(), { moderation: limiter }).lockChannel(BOUND);
  await host(messageEvent(), { moderation: limiter }).editChannel(BOUND, { slowmode: 10 });
  await assert.rejects(host(messageEvent(), { moderation: limiter }).deleteChannel(GENERAL), refused(/slow down/));
});

test("a bot with manageChannels asks for Manage Channels and Manage Roles", () => {
  assert.equal(botPermissions(manage), BOT_PERMISSIONS | MANAGE_CHANNEL_PERMISSIONS);
  assert.equal(MANAGE_CHANNEL_PERMISSIONS, Permissions.MANAGE_CHANNELS | Permissions.MANAGE_ROLES);
  for (const bit of [Permissions.ADMINISTRATOR, Permissions.MANAGE_GUILD]) assert.equal(botPermissions(manage) & bit, 0n);
});
