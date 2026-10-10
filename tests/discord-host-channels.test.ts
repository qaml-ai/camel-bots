// ctx.discord's threads, channels and history (src/discord/host.ts, manage.ts): what a bot may touch (its bound
// channels, what it made, threads in either, its own servers), the manifest capabilities, idempotent creates across a
// retried handler, clear refusals, and the rates, against Discord faked at its HTTP boundary.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { BotEvent, MessageEvent, ScheduleEvent } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, HostError, SendLimiter, createLimiter } from "../src/discord/host.ts";
import { BOT_PERMISSIONS, CHANNEL_PERMISSIONS } from "../src/discord/install.ts";
import { MANAGE_LIMITS, MEMBER_ALLOW, SELF_ALLOW } from "../src/discord/manage.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { FakeRest, snowflake, type RecordedRequest } from "./discord/fakes.ts";

const APP = "500000000000000001";
const ME = "500000000000000009";
const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const BOUND = "200000000000000001";
const ELSEWHERE = "200000000000000003";
const CATEGORY = "200000000000000004";
const ANA = "300000000000000001";
const BO = "300000000000000002";
const STAFF = "400000000000000001";
const BOT_ROLE = "400000000000000002";
const VIEW = 1n << 10n;

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 300, maxRetries: 0 });

/** What the fake Discord holds: channels by id (threads with their parents), and the active threads. */
let channels: Map<string, { id: string; type: number; guild_id: string; parent_id?: string | null; name: string }>;
let messages: Array<Record<string, unknown>>;
/** Answer this request with this instead. */
let override: ((req: RecordedRequest) => ReturnType<typeof fake.handler>) | null;

beforeEach(() => {
  fake.requests.length = 0;
  override = null;
  channels = new Map([
    [BOUND, { id: BOUND, type: 0, guild_id: GUILD, name: "support" }],
    [ELSEWHERE, { id: ELSEWHERE, type: 0, guild_id: GUILD, name: "general" }],
    [CATEGORY, { id: CATEGORY, type: 4, guild_id: GUILD, name: "Tickets" }],
  ]);
  messages = [];
  fake.handler = (req) => {
    const out = override?.(req);
    if (out) return out;
    const path = req.path.split("?")[0]!;
    if (req.method === "GET" && path === "/users/@me") return { body: { id: ME, username: "camel", bot: true } };
    let m = /^\/channels\/(\d+)$/.exec(path);
    if (m && req.method === "GET") return channels.has(m[1]!) ? { body: channels.get(m[1]!) } : { status: 404, body: { code: 10003, message: "Unknown Channel" } };
    if (m && req.method === "PATCH") return channels.has(m[1]!) ? { body: channels.get(m[1]!) } : { status: 404, body: { code: 10003, message: "Unknown Channel" } };
    if (m && req.method === "DELETE") return channels.delete(m[1]!) ? { body: {} } : { status: 404, body: { code: 10003, message: "Unknown Channel" } };
    if ((m = /^\/channels\/(\d+)\/threads$/.exec(path)) && req.method === "POST") {
      const id = fake.nextId();
      channels.set(id, { id, type: req.body.type, guild_id: GUILD, parent_id: m[1]!, name: req.body.name });
      return { body: { id } };
    }
    if ((m = /^\/channels\/(\d+)\/messages\/\d+\/threads$/.exec(path)) && req.method === "POST") {
      const id = fake.nextId();
      channels.set(id, { id, type: 11, guild_id: GUILD, parent_id: m[1]!, name: req.body.name });
      return { body: { id } };
    }
    if ((m = /^\/guilds\/(\d+)\/channels$/.exec(path))) {
      if (req.method === "GET") return { body: [...channels.values()].filter((c) => c.guild_id === m![1] && ![10, 11, 12].includes(c.type)) };
      const id = fake.nextId();
      channels.set(id, { id, type: 0, guild_id: m[1]!, parent_id: req.body.parent_id ?? null, name: String(req.body.name).toLowerCase().replace(/\s+/g, "-") });
      return { body: { id } };
    }
    if ((m = /^\/guilds\/(\d+)\/threads\/active$/.exec(path))) return { body: { threads: [...channels.values()].filter((c) => c.guild_id === m![1] && [10, 11, 12].includes(c.type)) } };
    if ((m = /^\/guilds\/\d+\/roles\/(\d+)$/.exec(path))) return { body: { id: m[1], managed: m[1] === BOT_ROLE } };
    if (/^\/channels\/\d+\/messages$/.test(path) && req.method === "GET") return { body: messages };
    return undefined;
  };
});

const directory = new MemoryBotDirectory();
await directory.upsertBot({ id: "ticket1", name: "ticket" });
await directory.upsertBot({ id: "rex1", name: "rex" });
await directory.bind("ticket1", GUILD, [BOUND]);
await directory.bind("rex1", GUILD, [ELSEWHERE]);

const messageEvent = (fields: Partial<MessageEvent> = {}): MessageEvent => ({
  kind: "message", bot: "ticket1", guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(),
  message: { id: snowflake(), content: "ticket please", mentionsBot: true }, ...fields,
});
const both = { channels: true, history: true };
const host = (event: BotEvent = messageEvent(), options: { capabilities?: { channels?: boolean; history?: boolean }; limiter?: SendLimiter; creates?: SendLimiter } = {}) =>
  new DiscordBotHost({
    rest, applicationId: APP, directory, limiter: options.limiter ?? new SendLimiter({ limit: 1000 }), event, maxActionsPerEvent: 100,
    capabilities: options.capabilities ?? both, createLimiter: options.creates ?? createLimiter(), threads: new ThreadMap(),
  });
const refused = (pattern: RegExp) => (e: unknown) => e instanceof HostError && pattern.test(e.message);
const writes = () => fake.requests.filter((r) => r.method !== "GET");

test("without the manifest's capability, nothing reaches Discord: channels for threads and channels, history for messages", async () => {
  const h = host(messageEvent(), { capabilities: {} });
  await assert.rejects(h.createThread(BOUND, { name: "t" }), refused(/createThread needs `channels: true` in the bot's manifest/));
  await assert.rejects(h.createChannel({ name: "t" }), refused(/channels: true/));
  await assert.rejects(h.addMember(BOUND, ANA), refused(/channels: true/));
  await assert.rejects(h.deleteChannel(BOUND), refused(/channels: true/));
  await assert.rejects(h.fetchMessages(BOUND, {}), refused(/fetchMessages needs `history: true`/));
  await assert.rejects(host(messageEvent(), { capabilities: { channels: true } }).fetchMessages(BOUND, {}), refused(/history: true/));
  assert.equal(fake.requests.length, 0);
});

test("a private thread in a bound channel: invitable false, the bot in the audit log, its members added, and then the bot's to use", async () => {
  const h = host();
  const { id } = await h.createThread(BOUND, { name: "ticket-1", members: [ANA, BO] });
  const [created] = fake.find("POST", `/channels/${BOUND}/threads`);
  assert.deepEqual(created!.body, { name: "ticket-1", type: 12, auto_archive_duration: 1440, invitable: false });
  assert.equal(decodeURIComponent(String(created!.headers["x-audit-log-reason"])), "camel bot ticket (ticket1)");
  assert.deepEqual(fake.find("PUT", /thread-members/).map((r) => r.path), [`/channels/${id}/thread-members/${ANA}`, `/channels/${id}/thread-members/${BO}`]);
  assert.equal((await directory.createdChannel("ticket1", id))?.parent, BOUND);
  // It sends there, archives and locks it, adds and removes members, and reads it back.
  await h.send(id, "Hi Ana, a person will be with you soon.");
  await h.editThread(id, { archived: true, locked: true });
  assert.deepEqual(fake.find("PATCH", `/channels/${id}`)[0]!.body, { archived: true, locked: true });
  await h.removeMember(id, BO);
  assert.equal(fake.find("DELETE", `/channels/${id}/thread-members/${BO}`).length, 1);
  await assert.rejects(h.removeMember(id, ME), refused(/can't remove its app/));
  // A public one starts from a message; a private one can't.
  await assert.rejects(h.createThread(BOUND, { name: "x", private: true, message: snowflake() }), refused(/public: pass private: false/));
  await h.createThread(BOUND, { name: "from-msg", private: false, message: "900000000000000010", autoArchive: 60 });
  assert.deepEqual(fake.find("POST", `/channels/${BOUND}/messages/900000000000000010/threads`)[0]!.body, { name: "from-msg", auto_archive_duration: 60 });
});

test("threads only in the bot's channels; thread changes only on threads there; nothing in another bot's channel", async () => {
  const h = host();
  await assert.rejects(h.createThread(ELSEWHERE, { name: "t" }), refused(/in its own channels/));
  // A thread someone else made under a bound channel is the bot's to archive; one under another channel isn't.
  channels.set("200000000000000050", { id: "200000000000000050", type: 11, guild_id: GUILD, parent_id: BOUND, name: "chat" });
  channels.set("200000000000000051", { id: "200000000000000051", type: 11, guild_id: GUILD, parent_id: ELSEWHERE, name: "chat" });
  await h.editThread("200000000000000050", { archived: true });
  await assert.rejects(h.editThread("200000000000000051", { archived: true }), refused(/a thread in the bot's channels/));
  await assert.rejects(h.editThread(BOUND, { archived: true }), refused(/a thread in the bot's channels/));
  await assert.rejects(h.addMember("200000000000000051", ANA), refused(/a thread in the bot's channels, or a channel it made/));
  // Overwrites and deletes: never on a bound channel or a thread it didn't make.
  await assert.rejects(h.setPermissions(BOUND, { user: ANA }, { allow: ["view"] }), refused(/a channel the bot made/));
  await assert.rejects(h.deleteChannel(BOUND), refused(/a channel the bot made/));
  await assert.rejects(h.deleteChannel("200000000000000050"), refused(/a channel the bot made/));
  assert.deepEqual(writes().map((r) => `${r.method} ${r.path}`), ["PATCH /channels/200000000000000050"]);
});

test("a retried handler's creates get the first run's thread and channel, not new ones; without a delivery, each is new", async () => {
  const event = messageEvent({ delivery: "shared:MESSAGE_CREATE:900000000000000100" });
  const run = async () => {
    const h = host(event);
    const thread = await h.createThread(BOUND, { name: "ticket-2", members: [ANA] });
    const channel = await h.createChannel({ name: "ticket-2" });
    return [thread.id, channel.id];
  };
  const first = await run();
  const again = await run();
  assert.deepEqual(again, first);
  assert.equal(fake.find("POST", `/channels/${BOUND}/threads`).length, 1);
  assert.equal(fake.find("POST", `/guilds/${GUILD}/channels`).length, 1);
  // Members are added again (a no-op in Discord), in case the first run died before.
  assert.equal(fake.find("PUT", /thread-members/).length, 2);
  // The same event's other bot, and an event without a delivery, are their own.
  const plain = messageEvent();
  const [a, b] = [await host(plain).createThread(BOUND, { name: "t" }), await host(plain).createThread(BOUND, { name: "t" })];
  assert.notEqual(a.id, b.id);
  // A tool call's id keys it as a delivery would.
  const tool: BotEvent = { kind: "tool", bot: "ticket1", at: 0, guild: GUILD, channel: BOUND, user: null, name: "open_ticket", args: {}, call: { id: "call-7", agent: { name: "a", key: "k" }, turn: null } };
  assert.equal((await host(tool).createThread(BOUND, { name: "tool" })).id, (await host(tool).createThread(BOUND, { name: "tool" })).id);
});

test("a create whose answer never came is found on the retry, by name and parent, made since; one Discord refused is forgotten", async () => {
  const event = messageEvent({ delivery: "shared:MESSAGE_CREATE:900000000000000200" });
  // Discord makes the thread, but its answer is lost (the request times out).
  override = (req) => {
    if (req.method !== "POST" || req.path !== `/channels/${BOUND}/threads`) return undefined;
    // Made now: its id says when.
    const id = snowflake();
    channels.set(id, { id, type: 12, guild_id: GUILD, parent_id: BOUND, name: req.body.name });
    return { hang: true };
  };
  await assert.rejects(host(event).createThread(BOUND, { name: "ticket-3" }));
  override = null;
  const posted = fake.find("POST", `/channels/${BOUND}/threads`).length;
  const { id } = await host(event).createThread(BOUND, { name: "ticket-3" });
  assert.equal(fake.find("POST", `/channels/${BOUND}/threads`).length, posted, "found, not made again");
  assert.equal(channels.get(id)?.name, "ticket-3");
  assert.ok(await directory.createdChannel("ticket1", id));

  // Refused: nothing was made, so the retry makes it.
  const refusedEvent = messageEvent({ delivery: "shared:MESSAGE_CREATE:900000000000000201" });
  override = (req) => (req.method === "POST" && req.path === `/guilds/${GUILD}/channels` ? { status: 403, body: { code: 50013, message: "Missing Permissions" } } : undefined);
  await assert.rejects(host(refusedEvent).createChannel({ name: "ticket-4" }), (e: unknown) =>
    e instanceof HostError && /lacks the Manage Channels permission here/.test(e.message) && e.message.includes(`permissions=${BOT_PERMISSIONS | CHANNEL_PERMISSIONS}`) && e.message.includes(`guild_id=${GUILD}`));
  override = null;
  await host(refusedEvent).createChannel({ name: "ticket-4" });
  assert.equal(fake.find("POST", `/guilds/${GUILD}/channels`).length, 2);
});

test("a private channel: hidden from @everyone, open to the app, its members and roles; in the bot's servers and categories only", async () => {
  const h = host();
  const { id } = await h.createChannel({ name: "Ticket 5", topic: "Ana's order", category: CATEGORY, members: [ANA, ME], roles: [STAFF] });
  const [made] = fake.find("POST", `/guilds/${GUILD}/channels`);
  assert.deepEqual(made!.body, {
    name: "Ticket 5", type: 0, topic: "Ana's order", parent_id: CATEGORY,
    permission_overwrites: [
      { id: GUILD, type: 0, allow: "0", deny: String(VIEW) },
      { id: ME, type: 1, allow: String(SELF_ALLOW), deny: "0" },
      { id: ANA, type: 1, allow: String(MEMBER_ALLOW), deny: "0" },
      { id: STAFF, type: 0, allow: String(MEMBER_ALLOW), deny: "0" },
    ],
  });
  assert.equal((await directory.createdChannel("ticket1", id))?.kind, "channel");
  // A schedule (no server of its own) makes one in the bot's only server; never in a server it isn't in.
  const schedule: ScheduleEvent = { kind: "schedule", bot: "ticket1", name: "daily", at: 0, guild: null, channel: null, user: null, scheduledAt: 0, firedAt: 0 };
  await host(schedule).createChannel({ name: "report", private: false });
  assert.equal(fake.find("POST", `/guilds/${GUILD}/channels`)[1]!.body.permission_overwrites.length, 0);
  await assert.rejects(h.createChannel({ name: "x", guild: OTHER_GUILD }), refused(/only in servers it is added to/));
  await assert.rejects(h.createChannel({ name: "x", category: BOUND }), refused(/a category of that server/));
  // Never @everyone or a bot's role; at most 25 members and roles.
  await assert.rejects(h.createChannel({ name: "x", roles: [GUILD] }), refused(/@everyone/));
  await assert.rejects(h.createChannel({ name: "x", roles: [BOT_ROLE] }), refused(/belongs to a bot or an integration/));
  await assert.rejects(h.createChannel({ name: "x", members: Array.from({ length: 26 }, () => snowflake()) }), refused(/at most 25/));
  await assert.rejects(h.createChannel({ name: "" }), refused(/name must be a non-empty string/));
  assert.equal(fake.find("POST", `/guilds/${GUILD}/channels`).length, 2);
});

test("a made channel's members and overwrites: the bot's to change, never @everyone's, a bot role's or the app's own; then deleted", async () => {
  const h = host();
  const { id } = await h.createChannel({ name: "ticket-6", members: [ANA] });
  await h.addMember(id, BO);
  assert.deepEqual(fake.find("PUT", `/channels/${id}/permissions/${BO}`)[0]!.body, { type: 1, allow: String(MEMBER_ALLOW), deny: "0" });
  await h.removeMember(id, BO);
  assert.equal(fake.find("DELETE", `/channels/${id}/permissions/${BO}`).length, 1);
  await h.setPermissions(id, { role: STAFF }, { allow: ["view", "send", "history"], deny: ["attach"] });
  assert.deepEqual(fake.find("PUT", `/channels/${id}/permissions/${STAFF}`)[0]!.body, { type: 0, allow: String(MEMBER_ALLOW), deny: String(1n << 15n) });
  await h.setPermissions(id, { user: ANA }, null);
  assert.equal(fake.find("DELETE", `/channels/${id}/permissions/${ANA}`).length, 1);
  await assert.rejects(h.setPermissions(id, { role: GUILD }, { deny: ["view"] }), refused(/@everyone/));
  await assert.rejects(h.setPermissions(id, { role: BOT_ROLE }, { allow: ["view"] }), refused(/bot or an integration/));
  await assert.rejects(h.setPermissions(id, { user: ME }, { deny: ["view"] }), refused(/its app's own/));
  await assert.rejects(h.setPermissions(id, { user: ANA }, { allow: ["manage" as "view"] }), refused(/allow must be a list of view, send, history, react, attach, embed/));
  await assert.rejects(h.setPermissions(id, { user: ANA }, { allow: ["view"], deny: ["view"] }), refused(/both allowed and denied/));
  // Another bot (even in the same server) can't touch it, nor read it.
  const rex = host(messageEvent({ bot: "rex1", channel: ELSEWHERE }));
  await assert.rejects(rex.setPermissions(id, { user: BO }, { allow: ["view"] }), refused(/a channel the bot made/));
  await assert.rejects(rex.deleteChannel(id), refused(/a channel the bot made/));
  await assert.rejects(rex.fetchMessages(id, {}), refused(/reads the bot's own channels/));
  await assert.rejects(rex.send(id, "hi"), refused(/only use the channels it is added to/));
  await h.deleteChannel(id);
  assert.equal(fake.find("DELETE", `/channels/${id}`).length, 1);
  assert.equal(await directory.createdChannel("ticket1", id), null);
  await assert.rejects(h.addMember(id, BO), refused(/a thread in the bot's channels, or a channel it made/));
});

test("a bot no longer in a server can't touch what it made there", async () => {
  await directory.upsertBot({ id: "gone1", name: "gone" });
  await directory.bind("gone1", GUILD, [BOUND]);
  const event = messageEvent({ bot: "gone1" });
  const { id } = await host(event).createChannel({ name: "ticket-7" });
  await directory.unbind("gone1", GUILD);
  await assert.rejects(host(event).deleteChannel(id), refused(/a channel the bot made/));
  await assert.rejects(host({ ...event, channel: ELSEWHERE }).send(id, "hi"), refused(/only use the channels/));
});

test("history: oldest first, from the bot's channels, threads and what it made; paged as asked", async () => {
  const at = (s: number) => new Date(1_700_000_000_000 + s * 1000).toISOString();
  messages = [
    { id: "900000000000000303", channel_id: BOUND, content: "third", author: { id: ME, username: "camel", bot: true }, timestamp: at(3), edited_timestamp: at(4) },
    { id: "900000000000000302", channel_id: BOUND, content: "second", author: { id: BO, username: "bo", global_name: "Bo" }, timestamp: at(2), message_reference: { message_id: "900000000000000301" } },
    { id: "900000000000000301", channel_id: BOUND, content: "first", author: { id: ANA, username: "ana" }, timestamp: at(1), attachments: [{ id: "1", filename: "a.png", url: "https://cdn.discordapp.com/a.png", content_type: "image/png", size: 3 }] },
  ];
  const h = host();
  const page = await h.fetchMessages(BOUND, { limit: 3, before: "900000000000000400" });
  assert.deepEqual(page.map((m) => m.content), ["first", "second", "third"]);
  assert.deepEqual(page[0], { id: "900000000000000301", content: "first", author: { id: ANA, name: "ana", bot: false }, at: Date.parse(at(1)), attachments: [{ id: "1", name: "a.png", url: "https://cdn.discordapp.com/a.png", contentType: "image/png", size: 3 }] });
  assert.equal(page[1]!.replyTo, "900000000000000301");
  assert.deepEqual([page[2]!.author.bot, page[2]!.editedAt], [true, Date.parse(at(4))]);
  assert.match(fake.find("GET", /\/messages/)[0]!.path, /limit=3&before=900000000000000400/);
  const { id } = await h.createChannel({ name: "ticket-8" });
  assert.equal((await h.fetchMessages(id, {})).length, 3);
  assert.match(fake.find("GET", /\/messages/)[1]!.path, /limit=50/);
  // Not the event's channel, when it isn't one of the bot's (it was mentioned there), nor another bot's.
  await assert.rejects(host(messageEvent({ channel: ELSEWHERE })).fetchMessages(ELSEWHERE, {}), refused(/reads the bot's own channels/));
  await assert.rejects(h.fetchMessages(BOUND, { limit: 101 }), refused(/limit must be 1-100/));
  await assert.rejects(h.fetchMessages(BOUND, { before: "1", after: "2" }), refused(/Discord id/));
});

test("rates: creates per minute per bot, live channels per server (less those deleted in Discord since), and Discord's refusals said plainly", async () => {
  const creates = new SendLimiter({ limit: 2, windowMs: 60_000, what: "threads and channels" });
  await host(messageEvent(), { creates }).createThread(BOUND, { name: "a" });
  await host(messageEvent(), { creates }).createThread(BOUND, { name: "b" });
  await assert.rejects(host(messageEvent(), { creates }).createThread(BOUND, { name: "c" }), refused(/slow down: a bot can make 2 threads and channels per 60 s/));
  assert.equal(createLimiter().constructor, SendLimiter);

  await directory.upsertBot({ id: "many1", name: "many" });
  await directory.bind("many1", GUILD, [BOUND]);
  const event = messageEvent({ bot: "many1" });
  const made: string[] = [];
  for (let i = 0; i < MANAGE_LIMITS.liveChannels; i++) made.push((await host(event).createChannel({ name: `t-${i}` })).id);
  await assert.rejects(host(event).createChannel({ name: "one-more" }), refused(/at most 50 channels it made in a server/));
  // Someone deleted one in Discord: it no longer counts.
  channels.delete(made[0]!);
  await host(event).createChannel({ name: "one-more" });
  assert.equal(await directory.createdChannel("many1", made[0]!), null);

  // A user who isn't in the server, a channel deleted in Discord: plain words, and a gone channel is forgotten.
  const { id: thread } = await host().createThread(BOUND, { name: "d" });
  override = (req) => (req.method === "PUT" && /thread-members/.test(req.path) ? { status: 404, body: { code: 10007, message: "Unknown Member" } } : undefined);
  await assert.rejects(host().addMember(thread, BO), refused(/isn't a member of this server/));
  override = null;
  channels.delete(thread);
  await assert.rejects(host().editThread(thread, { locked: true }), refused(/doesn't exist any more/));
  assert.equal(await directory.createdChannel("ticket1", thread), null);
});
