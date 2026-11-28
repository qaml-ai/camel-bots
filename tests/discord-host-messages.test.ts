// ctx.discord's messages and nicknames (src/discord/host.ts, manage.ts): deleting anyone's messages in the bot's
// channels (one, or a bulk delete), DMs to its servers' members, and nicknames. The manifest capability, the audit log's
// reason, the ledger (discord_actions), Discord's refusals said plainly and the per-bot rates, against Discord faked at
// its HTTP boundary. And a shared-app bot's messages in DMs: each starts with its name line (src/discord/dm-line.ts),
// within Discord's room, and is counted (src/discord/dm-counts.ts).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { BotEvent, InteractionEvent, MessageEvent } from "../src/types.ts";
import { ComponentType, MessageFlags, type RawInteraction } from "../src/discord/api.ts";
import type { DmKind } from "../src/discord/dm-counts.ts";
import { DmChat, dmButtonRow } from "../src/discord/dm-chat.ts";
import { nameLine } from "../src/discord/dm-line.ts";
import { DESTRUCTIVE, type BreakerLimits } from "../src/discord/breaker.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, HostError, SendLimiter, deleteLimiter, dmLimiter } from "../src/discord/host.ts";
import { BOT_PERMISSIONS, MESSAGE_PERMISSIONS, MODERATION_PERMISSIONS, botPermissions } from "../src/discord/install.ts";
import { MANAGE_LIMITS, checkMessageIds } from "../src/discord/manage.ts";
import { Permissions } from "../src/discord/api.ts";
import { DiscordRest, type RequestOptions } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { FakeRest, snowflake, type RecordedRequest } from "./discord/fakes.ts";
import { resetDiscordGuard } from "../src/discord/invalid-requests.ts";

const APP = "500000000000000001";
const ME = "500000000000000009";
const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const STRANGERS = "100000000000000003";
const BOUND = "200000000000000001";
const ELSEWHERE = "200000000000000002";
const REX_CHANNEL = "200000000000000003";
const DM_CHANNEL = "200000000000000099";
const ANA = "300000000000000001";
const BO = "300000000000000002";
const OWNER = "300000000000000003";
const NOBODY = "300000000000000004";
const CLOSED = "300000000000000005";

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });

/** Who is in which server; the messages in the fake Discord, by channel/id. */
let members: Map<string, Set<string>>;
let messages: Set<string>;
let override: ((req: RecordedRequest) => ReturnType<typeof fake.handler>) | null;

beforeEach(async () => {
  // A test's refusals aren't the next test's (invalid-requests.ts remembers them for the same request).
  resetDiscordGuard();
  directory.actions.clear();
  await directory.guildInstalled(GUILD, "Cafe", { ownerId: OWNER });
  for (const user of [ANA, BO, CLOSED, ME, NOBODY]) await directory.recordChoice("mod1", user, Date.now());
  fake.requests.length = 0;
  override = null;
  members = new Map([[GUILD, new Set([ANA, BO, OWNER])], [OTHER_GUILD, new Set([CLOSED])]]);
  messages = new Set();
  fake.handler = (req) => {
    const out = override?.(req);
    if (out) return out;
    const path = req.path.split("?")[0]!;
    if (req.method === "GET" && path === "/users/@me") return { body: { id: ME, username: "camel", bot: true } };
    if (req.method === "GET" && /^\/guilds\/\d+$/.test(path)) return { body: { id: path.split("/")[2], name: "Cafe", owner_id: OWNER } };
    if (req.method === "GET" && /^\/channels\/\d+$/.test(path)) return { body: { id: path.split("/")[2], type: 0, guild_id: GUILD, name: "general" } };
    if (path.includes(`/${OWNER}`) && req.method !== "GET") return { status: 403, body: { code: 50013, message: "Missing Permissions" } };
    let m = /^\/guilds\/(\d+)\/members\/(\d+)$/.exec(path);
    if (m) {
      if (!members.get(m[1]!)?.has(m[2]!)) return { status: 404, body: { code: 10007, message: "Unknown Member" } };
      if (req.method === "PATCH") return { body: {} };
      return { body: { user: { id: m[2], username: "ana" }, roles: [], joined_at: "2026-01-02T03:04:05.000Z" } };
    }
    if (req.method === "POST" && path === "/users/@me/channels") return { body: { id: DM_CHANNEL, type: 1 } };
    if (req.method === "POST" && path === `/channels/${DM_CHANNEL}/messages`) {
      if (req.body.content?.includes("closed")) return { status: 403, body: { code: 50007, message: "Cannot send messages to this user" } };
      return { body: { id: fake.nextId() } };
    }
    if ((m = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(path)) && req.method === "DELETE") {
      return messages.delete(`${m[1]}/${m[2]}`) ? { status: 204 } : { status: 404, body: { code: 10008, message: "Unknown Message" } };
    }
    if ((m = /^\/channels\/(\d+)\/messages\/bulk-delete$/.exec(path))) {
      for (const id of req.body.messages) messages.delete(`${m[1]}/${id}`);
      return { status: 204 };
    }
    return undefined;
  };
});

const directory = new MemoryBotDirectory();
await directory.upsertBot({ id: "mod1", name: "mod" });
await directory.upsertBot({ id: "rex1", name: "rex" });
await directory.bind("mod1", GUILD, [BOUND]);
await directory.bind("mod1", OTHER_GUILD, ["200000000000000004"]);
await directory.bind("rex1", GUILD, [REX_CHANNEL, BOUND]);

const messageEvent = (fields: Partial<MessageEvent> = {}): MessageEvent => ({
  kind: "message", bot: "mod1", guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(),
  message: { id: snowflake(), content: "spam spam", mentionsBot: false }, ...fields,
});
const all = { channels: true, history: true, moderation: true, roles: true, messages: true };
type Capabilities = Partial<typeof all>;
const host = (event: BotEvent = messageEvent(), options: { rest?: DiscordRest; capabilities?: Capabilities; deletes?: SendLimiter; dms?: SendLimiter; deadline?: number; logs?: string[]; breaker?: BreakerLimits; dmLine?: string; counted?: DmKind[]; dmChat?: DmChat } = {}) =>
  new DiscordBotHost({
    ...(options.deadline ? { deadline: options.deadline } : {}), ...(options.dmLine ? { dmLine: options.dmLine } : {}), ...(options.counted ? { dms: { add: (kind: DmKind) => { options.counted!.push(kind); } } } : {}),
    ...(options.dmChat ? { dmChat: { chat: options.dmChat, name: "mod" } } : {}),
    rest: options.rest ?? rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event, maxActionsPerEvent: 100,
    capabilities: options.capabilities ?? all, moderationLimiter: new SendLimiter({ limit: 1000, windowMs: 60_000 }),
    deleteLimiter: options.deletes ?? new SendLimiter({ limit: 1000, windowMs: 60_000 }), dmLimiter: options.dms ?? new SendLimiter({ limit: 1000, windowMs: 60_000 }),
    threads: new ThreadMap(), ...(options.logs ? { log: (message: string, level?: string) => options.logs!.push(level === "warn" ? `warn: ${message}` : message) } : {}), ...(options.breaker ? { breaker: options.breaker } : {}),
  });
const refused = (pattern: RegExp) => (e: unknown) => e instanceof HostError && pattern.test(e.message);
const writes = () => fake.requests.filter((r) => r.method !== "GET");
const reason = (r: RecordedRequest) => decodeURIComponent(String(r.headers["x-audit-log-reason"]));
const posted = (channel: string) => { const id = snowflake(); messages.add(`${channel}/${id}`); return id; };
const ledger = () => [...directory.actions.get("mod1")!.values()];

test("without `messages`, deletes of others' messages and DMs never reach Discord; setNickname needs `moderation`", async () => {
  const none = host(messageEvent(), { capabilities: { moderation: true } });
  await assert.rejects(none.deleteMessage(BOUND, posted(BOUND), {}), refused(/deleteMessage needs `messages: true` in the bot's manifest/));
  await assert.rejects(none.deleteMessages(BOUND, [posted(BOUND), posted(BOUND)], {}), refused(/deleteMessages needs `messages: true`/));
  await assert.rejects(none.dm(ANA, "hi"), refused(/dm needs `messages: true`/));
  await assert.rejects(host(messageEvent(), { capabilities: { messages: true } }).setNickname(GUILD, ANA, "x", {}), refused(/setNickname needs `moderation: true`/));
  assert.equal(writes().length, 0);
});

test("without messages, only this event's server owner can be DMed once in 10 minutes, across hosts", async () => {
  const bot = `owner-dm-${snowflake()}`;
  await directory.upsertBot({ id: bot, name: "safety" });
  await directory.bind(bot, GUILD, [BOUND]);
  const event = messageEvent({ bot });
  const counted: DmKind[] = [];
  const h = () => host(event, { capabilities: {}, counted, dmLine: "**safety**" });
  const first = h();
  await first.getServer(GUILD);
  const reads = fake.find("GET", `/guilds/${GUILD}?with_counts=true`).length;
  const sent = await first.dm(OWNER, "Possible crisis");
  assert.equal(fake.find("GET", `/guilds/${GUILD}?with_counts=true`).length, reads, "reuses server details from this event");
  assert.equal(await directory.sentBy(DM_CHANNEL, sent.id), bot);
  assert.deepEqual(counted, ["bot_dm"]);
  assert.match(fake.find("POST", `/channels/${DM_CHANNEL}/messages`)[0]!.body.content, /safety.*Possible crisis/s);
  await assert.rejects(h().dm(OWNER, "Again"), refused(/the owner was already DMed in the last 10 minutes/));
  await assert.rejects(h().dm(ANA, "Other member"), refused(/dm needs `messages: true`/));
  await assert.rejects(host({ ...event, guild: null }, { capabilities: {} }).dm(OWNER, "No server"), refused(/dm needs `messages: true`/));
  // With messages the old behavior remains, including repeated DMs to the same owner.
  await directory.recordChoice(bot, OWNER, Date.now());
  await host(event).dm(OWNER, "Ordinary DM");
  await host(event).dm(OWNER, "Another ordinary DM");
  const reservation = directory.actions.get(bot)!.get(`owner-dm:${OWNER}`)!;
  reservation.at = Date.now() - 600_001;
  await h().dm(OWNER, "Ten minutes later");
  assert.equal(counted.length, 2);
});

test("a timer can name a server for an owner DM, only in the bot's servers and with the same owner cooldown", async () => {
  const bot = `owner-timer-${snowflake()}`;
  await directory.upsertBot({ id: bot, name: "timer-safety" });
  await directory.bind(bot, GUILD, [BOUND]);
  const event: BotEvent = { kind: "schedule", bot, guild: null, channel: null, user: null, at: Date.now(), name: "card", scheduledAt: Date.now(), firedAt: Date.now() };
  const h = () => host(event, { capabilities: {} });
  await assert.rejects(h().dm(OWNER, "No server"), refused(/dm needs `messages: true`/));
  await assert.rejects(h().dm(OWNER, "Other server", { guild: OTHER_GUILD }), refused(/dm reads only servers the bot is added to/));
  assert.equal(fake.find("GET", `/guilds/${OTHER_GUILD}?with_counts=true`).length, 0);
  await assert.rejects(h().dm(ANA, "Other member", { guild: GUILD }), refused(/dm needs `messages: true`/));
  const sent = await h().dm(OWNER, "Possible crisis", { guild: GUILD });
  assert.equal(await directory.sentBy(DM_CHANNEL, sent.id), bot);
  await assert.rejects(host(messageEvent({ bot }), { capabilities: {} }).dm(OWNER, "Again"), refused(/already DMed in the last 10 minutes/));
  await assert.rejects(h().dm(OWNER, "Again", { guild: GUILD }), refused(/already DMed in the last 10 minutes/));
});

test("owner DMs without messages keep the shared-server check and ordinary DM limiter", async () => {
  const bot = `owner-limit-${snowflake()}`;
  await directory.upsertBot({ id: bot, name: "limited-safety" });
  await directory.bind(bot, GUILD, [BOUND]);
  const event = messageEvent({ bot });
  members.get(GUILD)!.delete(OWNER);
  await assert.rejects(host(event, { capabilities: {} }).dm(OWNER, "Alert"), refused(/isn't a member of any server/));
  members.get(GUILD)!.add(OWNER);
  await assert.rejects(host(event, { capabilities: {}, dms: new SendLimiter({ limit: 0 }) }).dm(OWNER, "Alert"), refused(/slow down/));
  assert.equal(fake.find("POST", `/channels/${DM_CHANNEL}/messages`).length, 0);
});

test("deleteMessage: anyone's message in the bot's channels, with its reason in the audit log, the ledger and its logs", async () => {
  const logs: string[] = [];
  const id = posted(BOUND);
  await host(messageEvent(), { logs }).deleteMessage(BOUND, id, { reason: "spam" });
  const [call] = fake.find("DELETE", `/channels/${BOUND}/messages/${id}`);
  assert.ok(call);
  assert.equal(reason(call!), "camel bot mod (mod1): spam");
  assert.deepEqual(logs, [`deleted message ${id} in channel ${BOUND} (reason: spam)`]);
  assert.deepEqual(ledger().slice(-1).map((a) => [a.guild, a.action, a.target, a.reason, a.done]), [[GUILD, "deleteMessage", id, "spam", true]]);
  // Already gone (the author's, or a moderator's) is as good as deleted.
  await host().deleteMessage(BOUND, id, {});
});

test("deleteMessage: only in the bot's channels, never another camel bot's message, never in a DM", async () => {
  await assert.rejects(host().deleteMessage(ELSEWHERE, posted(ELSEWHERE), {}), refused(/isn't added to channel/));
  const rexs = posted(BOUND);
  await directory.recordSent("rex1", BOUND, rexs);
  await assert.rejects(host().deleteMessage(BOUND, rexs, {}), refused(/another camel bot's/));
  await assert.rejects(host().deleteMessages(BOUND, [posted(BOUND), rexs], {}), refused(/another camel bot's/));
  // Its own are fine.
  const own = posted(BOUND);
  await directory.recordSent("mod1", BOUND, own);
  await host().deleteMessage(BOUND, own, {});
  const dm = messageEvent({ guild: null, channel: DM_CHANNEL });
  await assert.rejects(host(dm).deleteMessage(DM_CHANNEL, snowflake(), {}), refused(/not in a DM/));
  assert.equal(fake.find("DELETE", new RegExp(`/messages/${rexs}$`)).length, 0);
});

test("deleteMessages: Discord's bulk delete for 2-100 messages under 14 days old; one is an ordinary delete", async () => {
  const logs: string[] = [];
  const ids = [posted(BOUND), posted(BOUND), posted(BOUND)];
  await host(messageEvent(), { logs }).deleteMessages(BOUND, ids, { reason: "purge" });
  const [bulk] = fake.find("POST", `/channels/${BOUND}/messages/bulk-delete`);
  assert.deepEqual(bulk!.body, { messages: ids });
  assert.equal(reason(bulk!), "camel bot mod (mod1): purge");
  assert.deepEqual(logs, [`deleted 3 messages in channel ${BOUND} (reason: purge)`]);
  assert.deepEqual(ledger().slice(-1).map((a) => [a.action, a.target]), [["deleteMessages", BOUND]]);

  const one = posted(BOUND);
  await host().deleteMessages(BOUND, [one, one], {});
  assert.equal(fake.find("DELETE", `/channels/${BOUND}/messages/${one}`).length, 1);

  const many = Array.from({ length: MANAGE_LIMITS.bulkDelete + 1 }, () => snowflake());
  await assert.rejects(host().deleteMessages(BOUND, many, {}), refused(/messageIds takes at most 100/));
  await assert.rejects(host().deleteMessages(BOUND, [] as string[], {}), refused(/non-empty array/));
  await assert.rejects(host().deleteMessages(BOUND, "123" as never, {}), refused(/non-empty array/));
  const old = String(((BigInt(Date.now() - 15 * 86_400_000) - 1420070400000n) << 22n));
  await assert.rejects(host().deleteMessages(BOUND, [snowflake(), old], {}), refused(/under 14 days old, and 1 of these are older: delete those one at a time/));
  assert.deepEqual(checkMessageIds([old], Date.now() - 2 * 86_400_000), [old]);

  // Discord's own 14-day refusal (its clock), said the same way.
  override = (req) => (req.path.endsWith("/bulk-delete") ? { status: 400, body: { code: 50034, message: "You can only bulk delete messages that are under 14 days old." } } : undefined);
  await assert.rejects(host().deleteMessages(BOUND, [posted(BOUND), posted(BOUND)], {}), refused(/only messages under 14 days old/));
});

test("the moderation breaker counts each message deleted, a bulk delete's every one; past its limit deletes, bans and kicks stop, DMs don't", async () => {
  await directory.upsertBot({ id: "purge1", name: "purge" });
  await directory.bind("purge1", GUILD, [BOUND]);
  const breaker: BreakerLimits = { windowMin: 10, cooloffMin: 30, max: { members: 20, channels: 5, roles: 5, expressions: 10, events: 5, messages: 10, joins: 50, voice: 60, ranks: 60, erlc: 20 } };
  const h = () => host(messageEvent({ bot: "purge1" }), { breaker });
  const fresh = (n: number) => Array.from({ length: n }, () => posted(BOUND));
  const stopped = refused(/^camel bots stopped this bot's bans and kicks, deletes of channels, deletes of roles, deletes of emojis and stickers, deletes of scheduled events, deletes of other people's messages, adding people to servers, moving and disconnecting members in voice, Roblox rank changes and ER:LC bans, kicks and unbans for 30 more min .*: more than 10 messages deleted in 10 minutes/);
  await h().deleteMessage(BOUND, posted(BOUND), {});
  await h().deleteMessages(BOUND, fresh(6), {});
  // One already gone isn't counted: nothing was deleted.
  await h().deleteMessage(BOUND, snowflake(), {});
  assert.equal(await directory.destroyed("purge1", ["deleteMessage", "deleteMessages"], 600_000), 7);
  // Four more would make 11: the whole bulk delete is refused, and none of its messages go.
  const four = fresh(4);
  const before = writes().length;
  await assert.rejects(h().deleteMessages(BOUND, four, {}), stopped);
  assert.equal(writes().length, before);
  assert.ok(four.every((id) => messages.has(`${BOUND}/${id}`)));
  assert.deepEqual([(await directory.breaker("purge1"))?.kind, (await directory.breaker("purge1"))?.count], ["messages", 11]);
  // Tripped: every destructive call, of any kind. DMs and nicknames aren't destructive.
  await assert.rejects(h().deleteMessage(BOUND, posted(BOUND), {}), stopped);
  await assert.rejects(h().ban(GUILD, BO, {}), stopped);
  await directory.recordChoice("purge1", ANA, Date.now());
  await h().dm(ANA, "You were warned.");
  await h().setNickname(GUILD, ANA, "calm", {});
  // The bot's own messages are still its own to delete (ctx.discord.delete isn't the breaker's).
  assert.deepEqual([DESTRUCTIVE.deleteMessage, DESTRUCTIVE.deleteMessages, DESTRUCTIVE.dm, DESTRUCTIVE.setNickname], ["messages", "messages", undefined, undefined]);
});

test("a missing Manage Messages says so, with the link that grants what the bot asks", async () => {
  override = (req) => (req.method === "DELETE" ? { status: 403, body: { code: 50013, message: "Missing Permissions" } } : undefined);
  await assert.rejects(host().deleteMessage(BOUND, posted(BOUND), {}), (e: unknown) => e instanceof HostError
    && /lacks the Manage Messages permission/.test(e.message) && e.message.includes(`permissions=${botPermissions(all)}`));
  // Nothing refused is left in the ledger.
  assert.ok(ledger().every((a) => a.done));
});

test("rates: 60 deletes a minute and 10 DMs a minute per bot, across its events", async () => {
  const deletes = deleteLimiter();
  for (let i = 0; i < MANAGE_LIMITS.deletesPerMinute; i++) await host(messageEvent(), { deletes }).deleteMessage(BOUND, posted(BOUND), {});
  await assert.rejects(host(messageEvent(), { deletes }).deleteMessage(BOUND, posted(BOUND), {}), refused(/slow down: a bot can make 60 message deletes per 60 s/));
  const dms = dmLimiter();
  for (let i = 0; i < MANAGE_LIMITS.dmsPerMinute; i++) await host(messageEvent(), { dms }).dm(ANA, "hello");
  await assert.rejects(host(messageEvent(), { dms }).dm(ANA, "hello"), refused(/slow down: a bot can make 10 DMs per 60 s/));
});

test("a DM past the rate waits for room while its event has time, then is refused", async (t) => {
  const started = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: started });
  t.mock.method(performance, "now", () => Date.now() - started);
  // Its rate-limit timestamps belong to this clock, not the file's shared real-time client.
  await directory.recordChoice("mod1", ANA, Date.now());
  const clockRest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });
  // Socket keep-alive timers use real time. Keep this clock test at the REST boundary; the other tests use HTTP.
  t.mock.method(clockRest, "request", async <T>(method: string, path: string, options: RequestOptions = {}): Promise<T> => {
    const response = await fake.handler({ method, path, body: options.body, headers: {}, at: Date.now() });
    assert.ok(response && (response.status ?? 200) < 400, `unexpected ${method} ${path}`);
    return response.body as T;
  });
  const dms = new SendLimiter({ limit: 1, windowMs: 300, what: "DMs" });
  const h = host(messageEvent(), { rest: clockRest, dms, deadline: started + 5_000 + 1_000 });
  await h.dm(ANA, "first");
  // HTTP work must not eat the window before the second DM reaches its limiter.
  // Observe that wait before advancing time; there is no timer-dependent polling in the test.
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  let finished = false;
  const wait = dms.wait.bind(dms);
  t.mock.method(dms, "wait", (...args: Parameters<SendLimiter["wait"]>) => {
    const result = wait(...args).then(() => { finished = true; });
    entered();
    return result;
  });
  const second = h.dm(ANA, "second");
  await waiting;
  assert.equal(finished, false, "the full window still blocks the second DM");
  t.mock.timers.tick(301);
  await second;
  assert.equal(h.spent.limiterMs, 301);
  await assert.rejects(host(messageEvent(), { rest: clockRest, dms, deadline: Date.now() + 5_000 }).dm(ANA, "no time"), refused(/slow down/));
});

test("dm: to a member of one of the bot's servers; recorded so their replies reach the bot; a retried event sends it once", async () => {
  const logs: string[] = [];
  const event = messageEvent({ delivery: "shared:MESSAGE_CREATE:900000000000000501" });
  const sent = await host(event, { logs }).dm(BO, { content: "You were warned: no spam." });
  const [open] = fake.find("POST", "/users/@me/channels");
  assert.deepEqual(open!.body, { recipient_id: BO });
  const [message] = fake.find("POST", `/channels/${DM_CHANNEL}/messages`);
  assert.equal(message!.body.content, "You were warned: no spam.");
  assert.equal(await directory.sentBy(DM_CHANNEL, sent.id), "mod1");
  assert.deepEqual(logs, [`sent a DM to user ${BO}`]);
  assert.deepEqual(ledger().slice(-1).map((a) => [a.guild, a.action, a.target, a.done]), [[GUILD, "dm", BO, true]]);
  // The retry asks Discord again with the same nonce, which gets the first DM back rather than a second.
  await host(event).dm(BO, { content: "You were warned: no spam." });
  const both = fake.find("POST", `/channels/${DM_CHANNEL}/messages`);
  assert.equal(both.length, 2);
  assert.ok(both[0]!.body.nonce && both[0]!.body.nonce === both[1]!.body.nonce && both[1]!.body.enforce_nonce === true);
});

test("dm: found in another of the bot's servers; refused for strangers, the app itself, and closed DMs", async () => {
  // Not in the event's server, but in another of the bot's.
  await host().dm(CLOSED, "hello");
  assert.ok(fake.find("GET", `/guilds/${OTHER_GUILD}/members/${CLOSED}`).length);
  await assert.rejects(host().dm(NOBODY, "hello"), refused(/isn't a member of any server this bot is added to/));
  members.set(STRANGERS, new Set([NOBODY]));
  await assert.rejects(host().dm(NOBODY, "hello"), refused(/isn't a member of any server/));
  await assert.rejects(host().dm(ME, "hello"), refused(/can't DM its own app/));
  await assert.rejects(host().dm(ANA, "your DMs are closed"), refused(/won't deliver a DM to that user: they turned off DMs/));
  await assert.rejects(host().dm(ANA, { content: "" }), refused(/invalid message/));
  assert.equal(fake.find("POST", "/users/@me/channels").length, 2);
});

test("dm: the person of a Chat in DMs click (dmOpened) asked for it, so no `messages: true` for them; anyone else still needs it", async () => {
  const clicked: InteractionEvent = {
    kind: "interaction", bot: "mod1", guild: GUILD, channel: BOUND, user: { id: BO, name: "Bo" }, at: Date.now(),
    customId: "dm", interaction: { id: snowflake(), token: "tok" }, message: { id: snowflake() }, dmOpened: true,
  };
  const none = host(clicked, { capabilities: {} });
  const sent = await none.dm(BO, "Where were we?");
  assert.equal(await directory.sentBy(DM_CHANNEL, sent.id), "mod1");
  await assert.rejects(none.dm(ANA, "hi"), refused(/dm needs `messages: true`/));
  // The same button without the mark (an own app's, plain): as ever.
  await assert.rejects(host({ ...clicked, dmOpened: undefined } as InteractionEvent, { capabilities: {} }).dm(BO, "hi"), refused(/dm needs `messages: true`/));
  assert.equal(fake.find("POST", `/channels/${DM_CHANNEL}/messages`).length, 1);
});

test("an ephemeral reply to a message goes to its author as a DM, never to the channel; without `messages`, said as a warning", async () => {
  const logs: string[] = [];
  const event = messageEvent({ user: { id: BO, name: "Bo" } });
  const { id } = await host(event, { capabilities: {}, logs }).reply(event, { content: "Only you: your ticket is #4", ephemeral: true });
  assert.deepEqual(writes().map((r) => `${r.method} ${r.path}`), ["POST /users/@me/channels", `POST /channels/${DM_CHANNEL}/messages`]);
  assert.deepEqual(fake.find("POST", "/users/@me/channels")[0]!.body, { recipient_id: BO });
  const [dm] = fake.find("POST", `/channels/${DM_CHANNEL}/messages`);
  assert.equal(dm!.body.content, "Only you: your ticket is #4");
  assert.equal(dm!.body.flags, undefined);
  assert.equal(await directory.sentBy(DM_CHANNEL, id!), "mod1");
  assert.deepEqual(logs, [`sent a DM to user ${BO}`, `warn: ctx.reply: ephemeral is only for replies to commands and interactions, so this message went to user ${BO} as a DM instead of the channel`]);
  // ctx.discord.send to the event's own channel is the same; to another channel it is refused.
  fake.requests.length = 0;
  assert.ok((await host(event, { capabilities: {} }).send(BOUND, { content: "psst", ephemeral: true })).id);
  assert.deepEqual(writes().map((r) => r.path), ["/users/@me/channels", `/channels/${DM_CHANNEL}/messages`]);
  await assert.rejects(host(messageEvent({ channel: ELSEWHERE }), { capabilities: {} }).send(BOUND, { content: "psst", ephemeral: true }), refused(/ephemeral is only for replies to commands and interactions: a message posted in a channel/));
  // A message the bot got wrong still fails as such.
  await assert.rejects(host(event).reply(event, { content: "", ephemeral: true }), refused(/invalid message/));
  assert.ok(!fake.requests.some((r) => r.method === "POST" && /^\/channels\/\d+\/messages$/.test(r.path) && r.path !== `/channels/${DM_CHANNEL}/messages`), "nothing is posted in a channel");
});

test("an ephemeral reply whose DM fails is not sent (a warning says why); in a DM it is a plain reply", async () => {
  const logs: string[] = [];
  const event = messageEvent();
  const { id } = await host(event, { logs }).reply(event, { content: "your DMs are closed", ephemeral: true });
  assert.equal(id, null);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /^warn: ctx\.reply: ephemeral is only for replies to commands and interactions, and the DM to user 300000000000000001 instead failed \(.*turned off DMs.*\): the message was not sent$/);
  assert.ok(!fake.requests.some((r) => r.path === `/channels/${BOUND}/messages`));
  // ctx.discord.send must return an id: there it throws.
  await assert.rejects(host(event).send(BOUND, { content: "your DMs are closed", ephemeral: true }), refused(/it was to go to the person as a DM instead, which failed/));
  // The DM rate: past it, dropped too.
  const dms = new SendLimiter({ limit: 0, windowMs: 60_000 });
  assert.equal((await host(event, { dms }).reply(event, { content: "hi", ephemeral: true })).id, null);

  fake.requests.length = 0;
  const inDm = messageEvent({ guild: null, channel: DM_CHANNEL });
  const dmLogs: string[] = [];
  await host(inDm, { logs: dmLogs }).reply(inDm, { content: "here", ephemeral: true });
  assert.deepEqual(writes().map((r) => r.path), [`/channels/${DM_CHANNEL}/messages`]);
  assert.equal(writes()[0]!.body.flags, undefined);
  assert.deepEqual(dmLogs, ["warn: ctx.reply: ephemeral was left out, as this conversation is a DM, which only that person sees"]);
});

test("setNickname: the member's nick with the reason; null resets it; never the app; the hierarchy said plainly", async () => {
  const logs: string[] = [];
  await host(messageEvent(), { logs }).setNickname(GUILD, ANA, " be nice ", { reason: "rude name" });
  await host(messageEvent(), { logs }).setNickname(GUILD, ANA, null, {});
  const calls = fake.find("PATCH", `/guilds/${GUILD}/members/${ANA}`);
  assert.deepEqual(calls.map((c) => c.body), [{ nick: "be nice" }, { nick: null }]);
  assert.equal(reason(calls[0]!), "camel bot mod (mod1): rude name");
  assert.deepEqual(logs, [`renamed user ${ANA} “be nice” in server ${GUILD} (reason: rude name)`, `reset user ${ANA}'s nickname in server ${GUILD}`]);
  await assert.rejects(host().setNickname(GUILD, ANA, "x".repeat(33), {}), refused(/32 characters at most/));
  await assert.rejects(host().setNickname(GUILD, ME, "x", {}), refused(/can't rename its own app/));
  await assert.rejects(host().setNickname(STRANGERS, ANA, "x", {}), refused(/only in servers it is added to/));
  await assert.rejects(host().setNickname(GUILD, OWNER, "x", {}), refused(/won't let the bot change that member's nickname: its app needs the Manage Nicknames permission/));
});

test("a bot asks for Manage Messages with `messages`, and Manage Nicknames with `moderation`", () => {
  assert.equal(botPermissions({ messages: true }), BOT_PERMISSIONS | MESSAGE_PERMISSIONS);
  assert.equal(MESSAGE_PERMISSIONS, Permissions.MANAGE_MESSAGES);
  assert.ok(MODERATION_PERMISSIONS & Permissions.MANAGE_NICKNAMES);
  assert.equal(botPermissions({ moderation: true }) & Permissions.MANAGE_MESSAGES, 0n);
});

// A shared-app bot's messages in a DM with camelBot start with its name line, so people can tell it from camel-builder
// and other bots there (docs/discord-ui.md, "DMs with camelBot"). The dispatcher passes `dmLine` for the shared app only.
const LINE = nameLine({ name: "mod" });
const inDm = (fields: Partial<MessageEvent> = {}) => messageEvent({ guild: null, channel: DM_CHANNEL, ...fields });
const dmPosts = () => fake.find("POST", `/channels/${DM_CHANNEL}/messages`).map((r) => r.body);
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const button = { type: "button" as const, label: "Again", customId: "again" };

test("in a DM, a shared-app bot's message starts with its name line: before text, as the content of embeds, files or buttons alone, as a layout's first text", async () => {
  const counted: DmKind[] = [];
  const event = inDm();
  const h = host(event, { dmLine: LINE, counted });
  await h.reply(event, "hi there");
  await h.send(DM_CHANNEL, { embeds: [{ title: "Score", description: "3-1" }] });
  await h.send(DM_CHANNEL, { files: [{ name: "a.png", data: png, contentType: "image/png" }] });
  await h.send(DM_CHANNEL, { components: [{ type: "row", components: [button] }] });
  await h.send(DM_CHANNEL, { layout: [{ type: "text", content: "## Score" }, { type: "row", components: [button] }] });
  const [text, embeds, files, buttons, layout] = dmPosts();
  assert.deepEqual([text.content, text.message_reference.message_id], ["-# mod\nhi there", event.message.id]);
  assert.deepEqual([embeds.content, embeds.embeds[0].title], ["-# mod", "Score"]);
  assert.deepEqual([files.content, files.attachments], ["-# mod", [{ id: 0, filename: "a.png" }]]);
  assert.deepEqual([buttons.content, buttons.components[0].components[0].label], ["-# mod", "Again"]);
  assert.deepEqual([layout.content, layout.flags], [undefined, MessageFlags.IS_COMPONENTS_V2]);
  assert.deepEqual(layout.components.slice(0, 2), [{ type: ComponentType.TEXT_DISPLAY, content: "-# mod" }, { type: ComponentType.TEXT_DISPLAY, content: "## Score" }]);
  assert.deepEqual(counted, ["bot_reply", "bot_reply", "bot_reply", "bot_reply", "bot_reply"]);
  // Its handle as written, whatever markdown would make of it.
  assert.equal(nameLine({ name: "dice_bot_2" }), "-# dice\\_bot\\_2");
});

test("in a DM, an edit puts the line back only where it sets content or a layout: Discord keeps what an edit leaves out", async () => {
  const counted: DmKind[] = [];
  const event = inDm();
  const h = host(event, { dmLine: LINE, counted });
  const { id } = await h.send(DM_CHANNEL, "first");
  await h.edit(DM_CHANNEL, id, "second");
  await h.edit(DM_CHANNEL, id, { embeds: [{ title: "Score" }] });
  await h.edit(DM_CHANNEL, id, { content: "", embeds: [{ title: "Score" }] });
  const laid = (await h.send(DM_CHANNEL, { layout: [{ type: "text", content: "v1" }] })).id;
  await h.edit(DM_CHANNEL, laid, { layout: [{ type: "text", content: "v2" }] });
  const edits = fake.requests.filter((r) => r.method === "PATCH").map((r) => r.body);
  assert.equal(edits[0].content, "-# mod\nsecond");
  assert.ok(!("content" in edits[1]), "embeds alone: the content and its line stay as they are");
  assert.equal(edits[2].content, "-# mod");
  assert.deepEqual([edits[3].content, edits[3].components[0], edits[3].components[1].content], [null, { type: ComponentType.TEXT_DISPLAY, content: "-# mod" }, "v2"]);
  assert.deepEqual(counted, ["bot_reply", "bot_reply"], "an edit is no new message");
});

const ROOM = 2000 - LINE.length - 1;
const SHORTENED = `warn: the DM was shortened to ${ROOM} characters, ending with "…", to fit the line with the bot's name ("-# mod") that starts its messages in DMs`;

test("in a DM, content that fits 2,000 characters but not with the name line is shortened to fit, ending with \"…\", and the bot's logs say so", async () => {
  const event = inDm();
  const logs: string[] = [];
  const h = host(event, { dmLine: LINE, logs });
  await h.send(DM_CHANNEL, "x".repeat(ROOM));
  assert.equal(dmPosts()[0].content, `-# mod\n${"x".repeat(ROOM)}`);
  assert.deepEqual(logs, [], "what fits is as written");
  // A bot that clips at 2,000 (`answer.slice(0, 2000)`): its reply, an edit of it.
  await h.reply(event, "y".repeat(1995));
  const { id } = await h.send(DM_CHANNEL, "first");
  await h.edit(DM_CHANNEL, id, "z".repeat(2000));
  const shortened = dmPosts()[1].content;
  assert.deepEqual([shortened.length, shortened.startsWith("-# mod\nyyy"), shortened.endsWith("y…")], [2000, true, true]);
  const edited = fake.requests.find((r) => r.method === "PATCH")!.body.content;
  assert.deepEqual([edited.length, edited.endsWith("z…")], [2000, true]);
  assert.deepEqual(logs, [SHORTENED, SHORTENED]);
  // Never half of an emoji.
  await h.send(DM_CHANNEL, `${"x".repeat(ROOM - 2)}😀😀`);
  assert.ok(dmPosts().at(-1).content.endsWith("x…"));
  // Past Discord's own 2,000 with something that can't be split, it is refused, as anywhere.
  await assert.rejects(h.send(DM_CHANNEL, { content: "x".repeat(2001), embeds: [{ title: "t" }] }), refused(/^invalid message: content is 2001 characters; the limit is 2000: a plain message up to about 9,500 characters is split for you/));
});

test("in a DM, a layout keeps room for the name line: one component and the line's characters less, and one over is refused, saying why", async () => {
  const event = inDm();
  const h = host(event, { dmLine: LINE });
  const texts = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "text" as const, content: `${i}` }));
  await h.send(DM_CHANNEL, { layout: texts(39) });
  assert.equal(dmPosts()[0].components.length, 40);
  await assert.rejects(h.send(DM_CHANNEL, { layout: texts(40) }), refused(/layout has 40 components .*; the limit is 39 in a DM, as the bot's messages there start with a line with its name \("-# mod"\)$/));
  await assert.rejects(h.send(DM_CHANNEL, { layout: [{ type: "text", content: "y".repeat(4000 - LINE.length + 1) }] }), refused(new RegExp(`characters in all; the limit is ${4000 - LINE.length} in a DM`)));
  assert.equal(dmPosts().length, 1);
  // Outside a DM, and for an own app's bot (no line), Discord's own room, as written.
  await host(messageEvent(), { dmLine: LINE }).send(BOUND, "x".repeat(2000));
  await host(event).send(DM_CHANNEL, "x".repeat(2000));
  await host(event).send(DM_CHANNEL, { layout: texts(40) });
  assert.equal(dmPosts()[1].content, "x".repeat(2000));
});

test("the line is only in DMs and only a shared-app bot's: never in a server, nor for an own app's bot, which aren't counted either", async () => {
  const counted: DmKind[] = [];
  const event = messageEvent();
  await host(event, { dmLine: LINE, counted }).reply(event, "in the server");
  await host(event, { dmLine: LINE, counted }).send(BOUND, { embeds: [{ title: "Score" }] });
  const [reply, embeds] = fake.find("POST", `/channels/${BOUND}/messages`).map((r) => r.body);
  assert.deepEqual([reply.content, embeds.content], ["in the server", undefined]);
  assert.deepEqual(counted, []);
  // An own app's bot: the dispatcher passes it neither the line nor the counts.
  const dm = inDm();
  await host(dm).reply(dm, "own app");
  assert.equal(dmPosts()[0].content, "own app");
});

test("ctx.discord.dm and an ephemeral reply sent as a DM start with the line too, within its room, and are counted apart", async () => {
  const counted: DmKind[] = [];
  const event = messageEvent({ user: { id: BO, name: "Bo" } });
  await host(event, { dmLine: LINE, counted }).dm(ANA, "hello from mod");
  await host(event, { dmLine: LINE, counted, capabilities: {} }).reply(event, { content: "only you", ephemeral: true });
  assert.deepEqual(dmPosts().map((body) => body.content), ["-# mod\nhello from mod", "-# mod\nonly you"]);
  assert.deepEqual(counted, ["bot_dm", "bot_ephemeral"]);
  // Clipped at 2,000: shortened to fit, with the warning, not refused.
  const logs: string[] = [];
  await host(event, { dmLine: LINE, logs }).dm(ANA, "d".repeat(1995));
  await host(event, { dmLine: LINE, logs, capabilities: {} }).reply(event, { content: "e".repeat(1995), ephemeral: true });
  const [dm, ephemeral] = dmPosts().slice(2).map((body) => body.content);
  assert.deepEqual([dm.length, dm.endsWith("d…"), ephemeral.length, ephemeral.endsWith("e…")], [2000, true, 2000, true]);
  assert.deepEqual(logs.filter((line) => line.startsWith("warn: the DM was shortened")), [SHORTENED, SHORTENED]);
});

test("a server interaction's reply has no line; a command's failure in a DM has it (finalize), as the bot's other DM messages", async () => {
  const counted: DmKind[] = [];
  const inServer: InteractionEvent = {
    kind: "interaction", bot: "mod1", guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(),
    customId: "again", interaction: { id: snowflake(), token: "srv" }, message: { id: snowflake() },
  };
  await host(inServer, { dmLine: LINE, counted }).reply(inServer, "rolled 6");
  assert.equal(fake.find("POST", `/webhooks/${APP}/srv`)[0]!.body.content, "rolled 6");
  assert.deepEqual(counted, []);
  // A form's submit in a DM ("thinking…") whose handler failed: said under the bot's name.
  const submitted: InteractionEvent = {
    kind: "interaction", bot: "mod1", guild: null, channel: DM_CHANNEL, user: { id: ANA, name: "Ana" }, at: Date.now(),
    customId: "form", interaction: { id: snowflake(), token: "dm" },
  };
  await host(submitted, { dmLine: LINE }).finalize({ ok: false });
  assert.equal(fake.find("PATCH", `/webhooks/${APP}/dm/messages/@original`)[0]!.body.content, "-# mod\nSomething went wrong running this command.");
  // In a server, and for an own app's bot, as before.
  const inServerForm = { ...submitted, guild: GUILD, channel: BOUND, interaction: { id: snowflake(), token: "srv-form" } };
  await host(inServerForm, { dmLine: LINE }).finalize({ ok: false });
  await host({ ...submitted, interaction: { id: snowflake(), token: "own" } }).finalize({ ok: false });
  assert.deepEqual([fake.find("PATCH", `/webhooks/${APP}/srv-form/messages/@original`)[0]!.body.content, fake.find("PATCH", `/webhooks/${APP}/own/messages/@original`)[0]!.body.content],
    ["Something went wrong running this command.", "Something went wrong running this command."]);
});

test("a button on its DM message: the edit of that message and the reply through the interaction have the line", async () => {
  const counted: DmKind[] = [];
  const event: InteractionEvent = {
    kind: "interaction", bot: "mod1", guild: null, channel: DM_CHANNEL, user: { id: ANA, name: "Ana" }, at: Date.now(),
    customId: "again", interaction: { id: snowflake(), token: "tok" }, message: { id: snowflake() },
  };
  const h = host(event, { dmLine: LINE, counted });
  await h.edit(DM_CHANNEL, event.message!.id, "rolled 4");
  await h.reply(event, "and again");
  assert.equal(fake.find("PATCH", `/webhooks/${APP}/tok/messages/@original`)[0]!.body.content, "-# mod\nrolled 4");
  assert.equal(fake.find("POST", `/webhooks/${APP}/tok`)[0]!.body.content, "-# mod\nand again");
  assert.deepEqual(counted, ["bot_reply"]);
});

// One button per bot on its newest DM message (src/discord/dm-chat.ts): Talk to while the person talks to someone else,
// Back to camel-builder while they talk to it. Discord's DM here keeps what is posted and edited, so a move is seen.
const MOD = { id: "mod1", name: "mod" };
const TALK = dmButtonRow(MOD, false);
const BACK = dmButtonRow(MOD, true);
/** The DM's messages as Discord has them, by id. */
let stored: Map<string, any>;
const keepDm = () => {
  stored = new Map();
  override = (req) => {
    const path = req.path.split("?")[0]!;
    if (req.method === "POST" && (path === `/channels/${DM_CHANNEL}/messages` || path.startsWith(`/webhooks/${APP}/`))) {
      const id = fake.nextId();
      stored.set(id, req.body);
      return { body: { id } };
    }
    const m = /^\/channels\/\d+\/messages\/(\d+)$/.exec(path);
    if (m && req.method === "GET") return stored.has(m[1]!) ? { body: { id: m[1], ...stored.get(m[1]!) } } : { status: 404, body: { code: 10008, message: "Unknown Message" } };
    if (m && req.method === "PATCH") {
      stored.set(m[1]!, { ...stored.get(m[1]!), ...req.body });
      return { body: { id: m[1] } };
    }
    return undefined;
  };
};
const chatting = (counted: DmKind[] = []) => new DmChat({ rest, directory, dms: { add: (kind) => { counted.push(kind); } } });
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "row" as const, components: [{ type: "button" as const, label: `B${i}`, customId: `b${i}` }] }));
const patches = () => fake.requests.filter((r) => r.method === "PATCH").map((r) => ({ id: r.path.split("/").at(-1), body: r.body }));

test("in a DM, a bot's newest message has its button: Talk to, or Back to camel-builder while they talk to it; it moves when the bot posts again", async () => {
  keepDm();
  await directory.setManifest("mod1", { dmChat: true });
  const user = "300000000000000011";
  const event = inDm({ user: { id: user, name: "Cy" } });
  const chat = chatting();
  const h = host(event, { dmLine: LINE, dmChat: chat });
  const first = await h.reply(event, "hi");
  assert.deepEqual(dmPosts()[0].components, [TALK]);
  assert.equal(dmPosts()[0].content, "-# mod\nhi");
  assert.deepEqual((await directory.dmTalk(user))!.buttons, { mod1: first.id });
  // They talk to camel-builder: it's the last message from a bot that chats in DMs other than that one.
  assert.deepEqual([(await directory.dmTalk(user))!.lastBot?.bot, (await directory.dmTalk(user))!.lastBot?.message], ["mod1", first.id]);
  // Its next, with rows of its own: the button in a row after them, and gone from the first (fetched and edited).
  const second = await h.send(DM_CHANNEL, { content: "again?", components: [{ type: "row", components: [button] }] });
  await chat.settled();
  assert.deepEqual(dmPosts()[1].components.map((row: any) => row.components[0].label), ["Again", "Talk to mod"]);
  assert.deepEqual(patches(), [{ id: first.id, body: { components: [] } }]);
  assert.deepEqual((await directory.dmTalk(user))!.buttons, { mod1: second.id });
  // Talking to it: Back to camel-builder, and its own row stays where it was on the older one.
  await directory.switchDm(user, "mod1");
  const third = await host(event, { dmLine: LINE, dmChat: chat }).send(DM_CHANNEL, "and now?");
  await chat.settled();
  assert.deepEqual(dmPosts()[2].components, [BACK]);
  assert.deepEqual(patches()[1], { id: second.id, body: { components: [{ type: 1, components: [{ type: 2, style: 1, label: "Again", custom_id: "b:mod1:again" }] }] } });
  assert.deepEqual((await directory.dmTalk(user))!.buttons, { mod1: third.id });
  // ctx.discord.dm, from a server event, moves it the same way.
  members.get(GUILD)!.add(user);
  const fromServer = messageEvent({ user: { id: BO, name: "Bo" } });
  await directory.recordChoice(fromServer.bot, user, Date.now());
  await host(fromServer, { dmLine: LINE, dmChat: chat }).dm(user, "a DM");
  await chat.settled();
  assert.deepEqual(dmPosts()[3].components, [BACK]);
  assert.equal(patches().length, 3);
  // A bot that doesn't chat in DMs: its line says so, and its message has no button while they don't talk to it.
  await directory.setManifest("mod1", {});
  await directory.switchDm(user, "@builder");
  await host(event, { dmLine: LINE, dmChat: chat }).send(DM_CHANNEL, "remember the meeting");
  assert.deepEqual([dmPosts()[4].content, dmPosts()[4].components], ["-# mod · can't read replies\nremember the meeting", undefined]);
});

test("in a DM, a message with no room for the button (5 rows, a layout near 40 components) leaves it on the older one, counted no_room", async () => {
  keepDm();
  await directory.setManifest("mod1", { dmChat: true });
  const user = "300000000000000012";
  const event = inDm({ user: { id: user, name: "Di" } });
  const counted: DmKind[] = [];
  const chat = chatting(counted);
  const h = host(event, { dmLine: LINE, dmChat: chat });
  const first = await h.send(DM_CHANNEL, "first");
  await h.send(DM_CHANNEL, { content: "pick one", components: rows(5) });
  await h.send(DM_CHANNEL, { layout: [...Array.from({ length: 38 }, (_, i) => ({ type: "text" as const, content: `${i}` }))] });
  assert.deepEqual([dmPosts()[1].components.length, dmPosts()[2].components.length], [5, 39]);
  await chat.settled();
  assert.deepEqual(patches(), [], "the first keeps it");
  assert.deepEqual((await directory.dmTalk(user))!.buttons, { mod1: first.id });
  assert.deepEqual(counted, ["no_room", "no_room"]);
  // 4 rows, or a layout two components short of 40: room for it.
  await h.send(DM_CHANNEL, { content: "pick one", components: rows(4) });
  const laid = await h.send(DM_CHANNEL, { layout: [...Array.from({ length: 37 }, (_, i) => ({ type: "text" as const, content: `${i}` }))] });
  assert.deepEqual([dmPosts()[3].components.length, dmPosts()[4].components.length, dmPosts()[4].components.at(-1)], [5, 39, TALK]);
  assert.deepEqual((await directory.dmTalk(user))!.buttons, { mod1: laid.id });
  assert.deepEqual(counted, ["no_room", "no_room"]);
  await chat.settled();
});

test("in a DM, the bot's edit of its message keeps the button where it sets the rows; an ephemeral message gets none", async () => {
  keepDm();
  await directory.setManifest("mod1", { dmChat: true });
  const user = "300000000000000013";
  const event = inDm({ user: { id: user, name: "Ed" } });
  const chat = chatting();
  const h = host(event, { dmLine: LINE, dmChat: chat });
  const older = await h.send(DM_CHANNEL, "older");
  const newest = await h.send(DM_CHANNEL, "score: 1");
  await chat.settled();
  fake.requests.length = 0;
  await h.edit(DM_CHANNEL, newest.id, { content: "score: 2", components: [{ type: "row", components: [button] }] });
  await h.edit(DM_CHANNEL, newest.id, "score: 3");
  await h.edit(DM_CHANNEL, older.id, { content: "older, edited", components: [{ type: "row", components: [button] }] });
  const [rowsSet, textOnly, olderSet] = patches();
  assert.deepEqual(rowsSet!.body.components.map((row: any) => row.components[0].label), ["Again", "Talk to mod"]);
  assert.ok(!("components" in textOnly!.body), "rows left out: Discord keeps them, the button too");
  assert.deepEqual(olderSet!.body.components.map((row: any) => row.components[0].label), ["Again"]);
  // An edit that fills all 5 rows: the button is gone, and the bot's next message gets it.
  await h.edit(DM_CHANNEL, newest.id, { content: "score: 4", components: rows(5) });
  assert.deepEqual((await directory.dmTalk(user))!.buttons, {});
  // A button's ephemeral answer in the DM: no button on it.
  const clicked: InteractionEvent = {
    kind: "interaction", bot: "mod1", guild: null, channel: DM_CHANNEL, user: { id: user, name: "Ed" }, at: Date.now(),
    customId: "again", interaction: { id: snowflake(), token: "eph" }, message: { id: newest.id },
  };
  await host(clicked, { dmLine: LINE, dmChat: chat }).reply(clicked, { content: "only you", ephemeral: true });
  const answer = fake.find("POST", `/webhooks/${APP}/eph`)[0]!.body;
  assert.deepEqual([answer.flags & MessageFlags.EPHEMERAL, answer.components], [MessageFlags.EPHEMERAL, undefined]);
  // Its public answer through the interaction gets it.
  await host(clicked, { dmLine: LINE, dmChat: chat }).reply(clicked, "for all");
  assert.deepEqual(fake.find("POST", `/webhooks/${APP}/eph`)[1]!.body.components, [TALK]);
});

test("a click switches the person and flips the clicked message's button; the switch box only when they really switched; the bot talked to before is relabelled", async () => {
  keepDm();
  await directory.setManifest("mod1", { dmChat: true });
  await directory.setManifest("rex1", { dmChat: true });
  const user = "300000000000000014";
  const counted: DmKind[] = [];
  const chat = new DmChat({ rest, directory, publicUrl: "https://bots.example", dms: { add: (kind) => { counted.push(kind); } } });
  const event = inDm({ user: { id: user, name: "Fy" } });
  const mod = () => host(event, { dmLine: LINE, dmChat: chat });
  const rex = () => new DiscordBotHost({ rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event: { ...event, bot: "rex1" }, dmLine: "-# rex", dmChat: { chat, name: "rex" } });
  const REX_TALK = dmButtonRow({ id: "rex1", name: "rex" }, false), REX_BACK = dmButtonRow({ id: "rex1", name: "rex" }, true);
  const again = { type: 1, components: [{ type: 2, style: 1, label: "Again", custom_id: "b:mod1:again" }] };
  const click = async (customId: string, message: string, fields: Partial<RawInteraction> = {}) => (await chat.component({
    id: snowflake(), application_id: APP, type: 3, token: "t", channel_id: DM_CHANNEL, user: { id: user, username: "fy" },
    message: { id: message, components: stored.get(message)?.components, flags: stored.get(message)?.flags }, data: { custom_id: customId, component_type: 2 }, ...fields,
  })).json();
  const talk = async () => (await directory.dmTalk(user))!;
  const boxes = () => dmPosts().filter((body) => body.embeds).map((body) => body.embeds[0].description);
  const modSaid = await mod().send(DM_CHANNEL, { content: "hi", components: [{ type: "row", components: [button] }] });
  const rexSaid = await rex().send(DM_CHANNEL, "woof");
  // Talk to mod: switched before the answer, which edits mod's message, its own row as it was and the button flipped.
  assert.deepEqual(await click("dm:t:mod1", modSaid.id), { type: 7, data: { components: [again, BACK] } });
  assert.deepEqual([(await talk()).to, (await talk()).buttons], ["mod1", { mod1: modSaid.id, rex1: rexSaid.id }]);
  // Then the switch box: the bot's name and picture (the site's icon, as it has none), recorded as camelBot's own.
  await chat.settled();
  assert.deepEqual(dmPosts().at(-1).embeds, [{ author: { name: "mod", icon_url: "https://bots.example/apple-touch-icon.png" }, description: "You're talking to mod now." }]);
  assert.equal(await directory.sentBy(DM_CHANNEL, [...stored.keys()].at(-1)!), "@camel", "a reply to it counts as typed");
  // The same click again (a double click): flipped as before, no second box, no switch counted.
  assert.deepEqual(await click("dm:t:mod1", modSaid.id), { type: 7, data: { components: [again, BACK] } });
  await chat.settled();
  assert.deepEqual([boxes(), counted], [["You're talking to mod now."], ["switch_button"]]);
  // mod's next message takes the button (Back). Talk to rex: switched, and mod's Back becomes Talk to mod.
  const modNow = await mod().send(DM_CHANNEL, "now you're here");
  assert.deepEqual(stored.get(modNow.id).components, [BACK]);
  assert.deepEqual(await click("dm:t:rex1", rexSaid.id), { type: 7, data: { components: [REX_BACK] } });
  await chat.settled();
  assert.equal((await talk()).to, "rex1");
  assert.deepEqual(stored.get(modNow.id).components, [TALK]);
  assert.deepEqual(stored.get(modSaid.id).components, [again], "the older one lost it when modNow took it");
  // A mistaken click is one click to undo: Back on the same message, now saying Talk to rex again; camel-builder's box.
  assert.deepEqual(await click("dm:b:rex1", rexSaid.id), { type: 7, data: { components: [REX_TALK] } });
  await chat.settled();
  assert.equal((await talk()).to, "@builder");
  assert.deepEqual(dmPosts().at(-1).embeds, [{ author: { name: "camel-builder", icon_url: "https://bots.example/apple-touch-icon.png" }, description: "You're talking to camel-builder now." }]);
  assert.deepEqual(counted, ["switch_button", "switch_button", "switch_button"]);
  // A layout's answer keeps its flag.
  const laid = await mod().send(DM_CHANNEL, { layout: [{ type: "text", content: "score: 1" }] });
  const flipped = await click("dm:t:mod1", laid.id);
  assert.deepEqual([flipped.data.flags, flipped.data.components.at(-1)], [MessageFlags.IS_COMPONENTS_V2, BACK]);
  await directory.switchDm(user, "@builder");
  // Talk to a bot that has stopped chatting in DMs since: no switch, the button off, and a note says so.
  await directory.setManifest("mod1", {});
  assert.deepEqual(await click("dm:t:mod1", modNow.id), { type: 7, data: { components: [] } });
  await chat.settled();
  assert.deepEqual([(await talk()).to, dmPosts().at(-1).content], ["@builder", "-# mod can't read messages now."]);
  // A button on a message the ledger says isn't that bot's: out of date, nothing changed.
  const stale = await click("dm:t:rex1", modNow.id);
  assert.deepEqual([stale.type, stale.data.content, stale.data.flags], [4, "This button is out of date.", MessageFlags.EPHEMERAL]);
  // Only in their own DM: elsewhere, refused privately.
  const elsewhere = await click("dm:t:rex1", rexSaid.id, { guild_id: GUILD, channel_id: BOUND });
  assert.equal(elsewhere.data.flags, MessageFlags.EPHEMERAL);
  assert.equal((await talk()).to, "@builder");
});

test("a click hands what it set off after its answer to the host when asked: the switch box is posted once that is done", async () => {
  keepDm();
  await directory.setManifest("mod1", { dmChat: true });
  const user = "300000000000000016";
  const chat = new DmChat({ rest, directory, publicUrl: "https://bots.example" });
  const said = await host(inDm({ user: { id: user, name: "Gu" } }), { dmLine: LINE, dmChat: chat }).send(DM_CHANNEL, "hi");
  await chat.settled();
  const given: Promise<unknown>[] = [];
  const answer = await chat.component({
    id: snowflake(), application_id: APP, type: 3, token: "t", channel_id: DM_CHANNEL, user: { id: user, username: "gu" },
    message: { id: said.id, components: stored.get(said.id)?.components, flags: stored.get(said.id)?.flags }, data: { custom_id: "dm:t:mod1", component_type: 2 },
  }, work => given.push(work));
  assert.equal((await answer.json()).type, 7);
  assert.equal(given.length, 1);
  await given[0];
  assert.deepEqual(dmPosts().at(-1).embeds, [{ author: { name: "mod", icon_url: "https://bots.example/apple-touch-icon.png" }, description: "You're talking to mod now." }]);
  await directory.switchDm(user, "@builder");
});

test("a layout that shows its own files has no room for the button (it would have to be sent back); a failed move is counted", async () => {
  keepDm();
  await directory.setManifest("mod1", { dmChat: true });
  const user = "300000000000000015";
  const counted: DmKind[] = [];
  const chat = chatting(counted);
  const h = host(inDm({ user: { id: user, name: "Gu" } }), { dmLine: LINE, dmChat: chat });
  const first = await h.send(DM_CHANNEL, "first");
  await h.send(DM_CHANNEL, { layout: [{ type: "text", content: "the log" }, { type: "file", url: "attachment://log.txt" }], files: [{ name: "log.txt", data: new TextEncoder().encode("hi"), contentType: "text/plain" }] });
  assert.equal(dmPosts()[1].components.length, 3, "its line, its text and its file: no button");
  assert.deepEqual([(await directory.dmTalk(user))!.buttons, counted], [{ mod1: first.id }, ["no_room"]]);
  // A picture from the web is no file of its own: room for it.
  await h.send(DM_CHANNEL, { layout: [{ type: "gallery", items: [{ url: "https://x.test/a.png" }] }] });
  assert.deepEqual(dmPosts()[2].components.at(-1), TALK);
  await chat.settled();
  // Discord failing the older message's fetch: the new one keeps the button, and the failure is counted.
  const failing = override!;
  override = (req) => req.method === "GET" ? { status: 500, body: { message: "oops" } } : failing(req);
  await h.send(DM_CHANNEL, "again");
  await chat.settled();
  assert.deepEqual(counted, ["no_room", "button_failed"]);
});

