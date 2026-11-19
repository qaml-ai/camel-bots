// ctx.discord's threads, channels and history (src/discord/host.ts, manage.ts): what a bot may touch (its bound
// channels, what it made, threads in either, its own servers), the manifest capabilities, idempotent creates across a
// retried handler, clear refusals, and the rates, against Discord faked at its HTTP boundary.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { avatarUrl } from "../src/discord/api.ts";
import type { BotEvent, MessageEvent, ScheduleEvent } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, HostError, SendLimiter, createLimiter } from "../src/discord/host.ts";
import { BOT_PERMISSIONS, CHANNEL_PERMISSIONS } from "../src/discord/install.ts";
import { MANAGE_LIMITS, MEMBER_ALLOW, SELF_ALLOW } from "../src/discord/manage.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { FakeRest, snowflake, type RecordedRequest } from "./discord/fakes.ts";
import { resetDiscordGuard } from "../src/discord/invalid-requests.ts";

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
// A create whose answer never comes times out (one test hangs a request on purpose): 2 s, since at 300 ms a slow runner
// timed out ordinary requests to the fake too.
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 2_000, maxRetries: 0 });

/** What the fake Discord holds: channels by id (threads with their parents), and the active threads. */
let channels: Map<string, { id: string; type: number; guild_id: string; parent_id?: string | null; name: string }>;
let messages: Array<Record<string, unknown>>;
/** Answer this request with this instead. */
let override: ((req: RecordedRequest) => ReturnType<typeof fake.handler>) | null;

beforeEach(() => {
  // A test's refusals aren't the next test's (invalid-requests.ts remembers them for the same request).
  resetDiscordGuard();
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

test("in a forum or media channel a thread is a post: started by its first message (its name when left out), public", async () => {
  const FORUM = "200000000000000070", MEDIA = "200000000000000071";
  channels.set(FORUM, { id: FORUM, type: 15, guild_id: GUILD, name: "ideas" });
  channels.set(MEDIA, { id: MEDIA, type: 16, guild_id: GUILD, name: "art" });
  await directory.bind("ticket1", GUILD, [BOUND, FORUM, MEDIA]);
  try {
    const h = host();
    const { id } = await h.createThread(FORUM, { name: "Dark mode", post: { content: "Who wants it?", embeds: [{ title: "Vote", color: 0x5865f2 }] }, members: [ANA] });
    const [created] = fake.find("POST", `/channels/${FORUM}/threads`);
    assert.deepEqual(created!.body, {
      name: "Dark mode", auto_archive_duration: 1440,
      message: { allowed_mentions: { parse: ["users"], replied_user: true }, content: "Who wants it?", embeds: [{ title: "Vote", color: 0x5865f2 }] },
    });
    assert.deepEqual(fake.find("PUT", /thread-members/).map((r) => r.path), [`/channels/${id}/thread-members/${ANA}`]);
    // Without one, its name is its text; a media channel's the same.
    await h.createThread(MEDIA, { name: "Sunset" });
    assert.deepEqual(fake.find("POST", `/channels/${MEDIA}/threads`)[0]!.body.message.content, "Sunset");
    await h.createThread(FORUM, { name: "Alert", post: { content: `<@&${STAFF}>`, pingRoles: [STAFF] } });
    assert.deepEqual(fake.find("POST", `/channels/${FORUM}/threads`).at(-1)!.body.message.allowed_mentions,
      { parse: ["users"], replied_user: true, roles: [STAFF] });
    // What a post can't be, and a post outside a forum.
    await assert.rejects(h.createThread(FORUM, { name: "x", private: true }), refused(/a forum post is public/));
    await assert.rejects(h.createThread(FORUM, { name: "x", private: false, message: "900000000000000010" }), refused(/not from a message/));
    await assert.rejects(h.createThread(FORUM, { name: "x", post: { content: "" } }), refused(/^invalid message/));
    await assert.rejects(h.createThread(BOUND, { name: "x", post: "hi" }), refused(/`post` is for a forum or media channel's post/));
    assert.equal(fake.find("POST", /\/threads$/).length, 3);
  } finally {
    await directory.bind("ticket1", GUILD, [BOUND]);
  }
});

test("a thread asked for in a thread of the bot's is made beside it, in its channel, with a warning; in another bot's thread, refused", async () => {
  const logs: string[] = [];
  // A button in a ticket thread under the bound channel (someone else's, or one the bot made) asks for another.
  channels.set("200000000000000060", { id: "200000000000000060", type: 12, guild_id: GUILD, parent_id: BOUND, name: "ticket-1" });
  const event: BotEvent = {
    kind: "interaction", bot: "ticket1", guild: GUILD, channel: "200000000000000060", user: { id: ANA, name: "Ana" }, at: Date.now(),
    interaction: { id: snowflake(), token: "tok" }, customId: "escalate", message: { id: snowflake() },
  };
  const h = new DiscordBotHost({
    rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event, maxActionsPerEvent: 100, capabilities: both, createLimiter: createLimiter(),
    threads: new ThreadMap(), log: (message, level) => logs.push(`${level}: ${message}`),
  });
  const { id } = await h.createThread("200000000000000060", { name: "staff-1", members: [ANA] });
  assert.deepEqual(fake.find("POST", /\/threads$/).map((r) => [r.path, r.body.type]), [[`/channels/${BOUND}/threads`, 12]]);
  assert.equal((await directory.createdChannel("ticket1", id))?.parent, BOUND);
  assert.deepEqual(logs, [`warn: ctx.discord.createThread: 200000000000000060 is a thread, and Discord has no thread in a thread, so “staff-1” was made in its channel ${BOUND}`]);
  // From a message in the thread: a thread of its own in the channel, public as asked.
  const second = await h.createThread(id, { name: "from-msg", private: false, message: "900000000000000011" });
  assert.equal(fake.find("POST", /\/messages\/\d+\/threads$/).length, 0);
  assert.deepEqual(fake.find("POST", `/channels/${BOUND}/threads`).at(-1)!.body, { name: "from-msg", type: 11, auto_archive_duration: 1440 });
  assert.ok(second.id);
  assert.match(logs.at(-1)!, /made in its channel \d+, not started from the message \(a message in a thread can't start one\)$/);
  // Another bot's channel's thread is none of this bot's: refused as before.
  channels.set("200000000000000061", { id: "200000000000000061", type: 11, guild_id: GUILD, parent_id: ELSEWHERE, name: "chat" });
  await assert.rejects(h.createThread("200000000000000061", { name: "t" }), refused(/in its own channels \(or ones it made\), not in a thread/));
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
  await assert.rejects(h.addMember("200000000000000051", ANA), refused(/a thread in the bot's channels/));
  // Members are a thread's: a channel's are set when it is made.
  await assert.rejects(h.addMember(BOUND, ANA), refused(/takes a thread, or a channel the bot made when the manifest has `roles: true` too. Without it, a channel's members are set when it is made: use a private thread \(createThread\), or recreate the channel with its members/));
  // Deletes: never of a bound channel or a thread it didn't make.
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
  // Past the 30 s the guard remembers Discord's refusal for (invalid-requests.ts): here, the ledger's part.
  resetDiscordGuard();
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

test("a ticket channel's own permissions as it is made: on top of its members and roles, only what a bot may set, in its server", async () => {
  const h = host();
  const { id } = await h.createChannel({
    name: "ticket-10", members: [ANA], roles: [STAFF],
    permissions: [{ user: ANA, allow: ["attach", "embed"], deny: ["history"] }, { role: STAFF, allow: ["manageThreads"] }, { user: BO, allow: ["view", "history"], deny: ["send"] }],
  });
  const bit = (n: bigint) => 1n << n;
  const ATTACH = bit(15n), EMBED = bit(14n), HISTORY = bit(16n), SEND = bit(11n), MANAGE_THREADS = bit(34n);
  assert.deepEqual(fake.find("POST", `/guilds/${GUILD}/channels`)[0]!.body.permission_overwrites, [
    { id: GUILD, type: 0, allow: "0", deny: String(VIEW) },
    { id: ME, type: 1, allow: String(SELF_ALLOW), deny: "0" },
    { id: ANA, type: 1, allow: String((MEMBER_ALLOW | ATTACH | EMBED) & ~HISTORY), deny: String(HISTORY) },
    { id: STAFF, type: 0, allow: String(MEMBER_ALLOW | MANAGE_THREADS), deny: "0" },
    { id: BO, type: 1, allow: String(VIEW | HISTORY), deny: String(SEND) },
  ]);
  assert.equal((await directory.createdChannel("ticket1", id))?.kind, "channel");
  const posted = () => fake.find("POST", `/guilds/${GUILD}/channels`).length;
  // Never @everyone, a bot's role, the app itself, another server's role, or a server-wide or dangerous permission.
  await assert.rejects(h.createChannel({ name: "x", permissions: [{ role: GUILD, deny: ["send"] }] }), refused(/@everyone/));
  await assert.rejects(h.createChannel({ name: "x", permissions: [{ role: BOT_ROLE, allow: ["view"] }] }), refused(/belongs to a bot or an integration/));
  await assert.rejects(h.createChannel({ name: "x", permissions: [{ user: ME, deny: ["send"] }] }), refused(/its app's own permissions/));
  override = (req) => (req.method === "GET" && req.path.startsWith(`/guilds/${GUILD}/roles/`) ? { status: 404, body: { code: 10011, message: "Unknown Role" } } : undefined);
  await assert.rejects(h.createChannel({ name: "x", permissions: [{ role: "400000000000000077", allow: ["view"] }] }), refused(/that role isn't in this server/));
  override = null;
  for (const name of ["administrator", "manageGuild", "manageWebhooks", "manageRoles", "ban"]) {
    await assert.rejects(h.createChannel({ name: "x", permissions: [{ user: BO, allow: [name as "view"] }] }), refused(/permissions\[0\] |allow must be a list of view/));
  }
  await assert.rejects(h.createChannel({ name: "x", permissions: [{ user: BO, allow: ["send"], deny: ["send"] }] }), refused(/both allowed and denied/));
  await assert.rejects(h.createChannel({ name: "x", permissions: [{ user: BO, role: STAFF } as never] }), refused(/permissions\[0\] is \{ user \} or \{ role \}/));
  await assert.rejects(h.createChannel({ name: "x", permissions: [{ user: BO, allow: ["view"] }, { user: BO, deny: ["send"] }] }), refused(/once at most/));
  await assert.rejects(h.createChannel({ name: "x", permissions: [{ user: BO, everything: true } as never] }), refused(/not everything/));
  await assert.rejects(h.createChannel({ name: "x", permissions: { user: BO } as never }), refused(/permissions must be a list/));
  await assert.rejects(h.createChannel({ name: "x", members: Array.from({ length: 20 }, () => snowflake()), permissions: Array.from({ length: 6 }, () => ({ user: snowflake(), allow: ["view" as const] })) }),
    refused(/members, roles and permissions take 25 at most together/));
  assert.equal(posted(), 1);
  // Discord lets the app give only what it has itself: said, with the grant link.
  override = (req) => (req.method === "POST" && req.path === `/guilds/${GUILD}/channels` ? { status: 403, body: { code: 50013, message: "Missing Permissions" } } : undefined);
  await assert.rejects(h.createChannel({ name: "x", permissions: [{ role: STAFF, allow: ["manageMessages"] }] }), (e: unknown) => e instanceof HostError
    && /won't let the bot make that channel with those permissions: its app needs the Manage Channels permission in this server, and can allow or deny only the permissions it has itself/.test(e.message)
    && e.message.includes(`permissions=${BOT_PERMISSIONS | CHANNEL_PERMISSIONS}`));
  override = null;
  // Without `channels`, nothing.
  await assert.rejects(host(messageEvent(), { capabilities: {} }).createChannel({ name: "x", permissions: [{ user: BO, allow: ["view"] }] }), refused(/channels: true/));
});

test("a made channel's members are fixed as it is made (no overwrite is ever changed after, so no Manage Roles); then deleted", async () => {
  const h = host();
  const { id } = await h.createChannel({ name: "ticket-6", members: [ANA] });
  await assert.rejects(h.addMember(id, BO), refused(/takes a thread, or a channel the bot made when the manifest has `roles: true` too. Without it, a channel's members are set when it is made: use a private thread \(createThread\), or recreate the channel with its members/));
  await assert.rejects(h.removeMember(id, ANA), refused(/recreate the channel with its members/));
  assert.equal(fake.requests.filter((r) => /\/permissions\//.test(r.path)).length, 0);
  // Another bot (even in the same server) can't touch it, nor read it.
  const rex = host(messageEvent({ bot: "rex1", channel: ELSEWHERE }));
  await assert.rejects(rex.deleteChannel(id), refused(/a channel the bot made/));
  await assert.rejects(rex.fetchMessages(id, {}), refused(/fetchMessages: this bot isn't added to channel \d+ \(#\S+\): it can only use the channels it is added to \(and the ones it made\)\. Add it/));
  await assert.rejects(rex.send(id, "hi"), refused(/only use the channels it is added to/));
  await h.deleteChannel(id);
  assert.equal(fake.find("DELETE", `/channels/${id}`).length, 1);
  assert.equal(await directory.createdChannel("ticket1", id), null);
  await assert.rejects(h.addMember(id, BO), refused(/a thread in the bot's channels/));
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
  assert.deepEqual(page[0], { id: "900000000000000301", content: "first", author: { id: ANA, name: "ana", avatar: avatarUrl({ id: ANA }), bot: false }, at: Date.parse(at(1)), attachments: [{ id: "1", name: "a.png", url: "https://cdn.discordapp.com/a.png", contentType: "image/png", size: 3 }] });
  assert.equal(page[1]!.replyTo, "900000000000000301");
  assert.deepEqual([page[2]!.author.bot, page[2]!.editedAt], [true, Date.parse(at(4))]);
  assert.match(fake.find("GET", /\/messages/)[0]!.path, /limit=3&before=900000000000000400/);
  const { id } = await h.createChannel({ name: "ticket-8" });
  assert.equal((await h.fetchMessages(id, {})).length, 3);
  assert.match(fake.find("GET", /\/messages/)[1]!.path, /limit=50/);
  // Not the event's channel, when it isn't one of the bot's (it was mentioned there), nor another bot's.
  await assert.rejects(host(messageEvent({ channel: ELSEWHERE })).fetchMessages(ELSEWHERE, {}), refused(/fetchMessages: this bot isn't added to channel \d+ \(#\S+\): it can only use the channels it is added to \(and the ones it made\)\. Add it/));
  await assert.rejects(h.fetchMessages(BOUND, { limit: 101 }), refused(/limit must be 1-100/));
  await assert.rejects(h.fetchMessages(BOUND, { before: "1", after: "2" }), refused(/Discord id/));
});

test("default budgets allow a 25-channel setup in one event without a platform throttle", async () => {
  const h = new DiscordBotHost({ rest, applicationId: APP, directory, limiter: new SendLimiter(), event: messageEvent(), capabilities: both });
  for (let i = 0; i < 25; i++) await h.createChannel({ name: `setup-${i}` });
  assert.equal(fake.find("POST", `/guilds/${GUILD}/channels`).length, 25);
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
  // A ticket bot's open tickets: all but the last made straight into the ledger and the fake server.
  const made: string[] = [];
  for (let i = 0; i < MANAGE_LIMITS.liveChannels - 1; i++) {
    const id = snowflake();
    channels.set(id, { id, type: 0, guild_id: GUILD, parent_id: null, name: `t-${i}` });
    await directory.startCreate("many1", `seed-${i}`, { guild: GUILD, parent: null, kind: "channel", name: `t-${i}` });
    await directory.finishCreate("many1", `seed-${i}`, id);
    made.push(id);
  }
  made.push((await host(event).createChannel({ name: "t-last" })).id);
  await assert.rejects(host(event).createChannel({ name: "one-more" }), refused(/at most 200 channels it made in a server/));
  // Someone deleted one in Discord: it no longer counts.
  channels.delete(made[0]!);
  await host(event).createChannel({ name: "one-more" });
  assert.equal(await directory.createdChannel("many1", made[0]!), null);
  // From 2026-11-16 Discord leaves channels the app can't view out of the server's list (and GET is 403): one it made
  // that someone hid from it still counts, and is not forgotten.
  const hiddenMade = made[1]!;
  override = (req) => {
    const path = req.path.split("?")[0]!;
    if (req.method === "GET" && path === `/guilds/${GUILD}/channels`) return { body: [...channels.values()].filter((c) => c.guild_id === GUILD && c.id !== hiddenMade && ![10, 11, 12].includes(c.type)) };
    if (req.method === "GET" && path === `/channels/${hiddenMade}`) return { status: 403, body: { code: 50001, message: "Missing Access" } };
    return undefined;
  };
  await assert.rejects(host(event).createChannel({ name: "two-more" }), refused(/at most 200 channels it made in a server/));
  assert.notEqual(await directory.createdChannel("many1", hiddenMade), null);
  override = null;

  // A user who isn't in the server, a channel deleted in Discord: plain words, and a gone channel is forgotten.
  const { id: thread } = await host().createThread(BOUND, { name: "d" });
  override = (req) => (req.method === "PUT" && /thread-members/.test(req.path) ? { status: 404, body: { code: 10007, message: "Unknown Member" } } : undefined);
  await assert.rejects(host().addMember(thread, BO), refused(/isn't a member of this server/));
  override = null;
  channels.delete(thread);
  await assert.rejects(host().editThread(thread, { locked: true }), refused(/doesn't exist any more/));
  assert.equal(await directory.createdChannel("ticket1", thread), null);
});

