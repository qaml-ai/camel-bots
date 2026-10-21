import { test, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { MessageEvent } from "../src/types.ts";
import { EDGE_INTENTS } from "../src/discord/api.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { Gateway, gatewayHandler, IdentifyQueue, SessionLimitError, shardOf } from "../src/discord/gateway.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { FakeGateway, FakeRest, snowflake, until } from "./discord/fakes.ts";

const fakeRest = await new FakeRest().start();
let gw: FakeGateway;
let gateway: Gateway | null = null;
after(() => fakeRest.stop());
beforeEach(async () => {
  gw = await new FakeGateway().start();
  fakeRest.handler = (r) =>
    r.path === "/gateway/bot" ? { body: { url: gw.url, shards: 2, session_start_limit: { total: 1000, remaining: 999, reset_after: 1000, max_concurrency: 1 } } } : undefined;
});
afterEach(async () => {
  gateway?.stop();
  gateway = null;
  await gw.stop();
});

function start(options: Partial<ConstructorParameters<typeof Gateway>[0]> = {}) {
  gateway = new Gateway({ token: "gw-token", intents: EDGE_INTENTS, rest: new DiscordRest({ token: "gw-token", baseUrl: fakeRest.url }), identifyIntervalMs: 100, reconnectBaseMs: 20, ...options });
  const dispatches: Array<{ t: string; d: any; shard: number }> = [];
  gateway.on("dispatch", (t: string, d: unknown, shard: number) => dispatches.push({ t, d, shard }));
  return { gateway, dispatches, ready: gateway.start() };
}

const identifies = () => gw.connections.flatMap((c) => c.received.filter((p) => p.op === 2).map((p) => p.d));

test("identifies every shard with its shard pair and the intents", async () => {
  // No heartbeats: a shard whose first ack came late (a stalled runner) would identify a second time.
  gw.heartbeatInterval = 3_600_000;
  const { dispatches, ready } = start();
  await ready;
  await gw.until(() => dispatches.filter((d) => d.t === "READY").length === 2);
  const ids = identifies();
  assert.deepEqual(ids.map((d) => d.shard).sort(), [[0, 2], [1, 2]]);
  assert.equal(ids[0].token, "gw-token");
  assert.equal(ids[0].intents, EDGE_INTENTS);
  assert.ok(gw.connections.every((c) => c.path.includes("v=10") && c.path.includes("encoding=json")));
});

test("identify spacing: one per interval per rate-limit key", async () => {
  // When the queue lets each shard identify, which it then sends at once. Not when READY comes back: under load the
  // first READY can come back late enough to land within the interval of the second (129 ms apart on a busy runner).
  // From when the first asked (its slot starts then) to when the second was let go: the first's own resolution can come
  // late on a busy runner, which would make the gap between the two resolutions look short.
  const asked: number[] = [];
  const stamps: number[] = [];
  const wait = IdentifyQueue.prototype.wait;
  IdentifyQueue.prototype.wait = async function (this: IdentifyQueue, shard: number) {
    asked.push(Date.now());
    await wait.call(this, shard);
    stamps.push(Date.now());
  };
  try {
    const { gateway, ready } = start({ identifyIntervalMs: 200 });
    let readies = 0;
    gateway.on("ready", () => readies++);
    await ready;
    await until(() => readies === 2, 3000);
  } finally {
    IdentifyQueue.prototype.wait = wait;
  }
  assert.equal(identifies().length, 2);
  // A timer can fire a millisecond before Date.now() reaches its due time.
  assert.ok(stamps[1]! - asked[0]! >= 199, `identifies ${stamps[1]! - asked[0]!} ms apart`);
});

test("runs only the shards it is given", async () => {
  const { dispatches, ready } = start({ shardIds: [1], totalShards: 4 });
  await ready;
  await gw.until(() => dispatches.some((d) => d.t === "READY"));
  assert.deepEqual(identifies().map((d) => d.shard), [[1, 4]]);
  assert.equal(dispatches[0]!.shard, 1);
  assert.equal(shardOf("100000000000000001", 4), Number((100000000000000001n >> 22n) % 4n));
});

test("heartbeats with the last sequence number", async () => {
  const { dispatches, ready } = start({ shardIds: [0] });
  await ready;
  await gw.until(() => dispatches.some((d) => d.t === "READY"));
  await gw.until(() => gw.connections[0]!.received.some((p) => p.op === 1 && p.d === 1));
});

test("resumes after a dropped connection and receives the events it missed", async () => {
  const { gateway, dispatches, ready } = start({ shardIds: [0], totalShards: 1 });
  await ready;
  await gw.until(() => dispatches.some((d) => d.t === "READY"));
  const first = gw.connections[0]!;
  const session = [...gw.sessions.keys()][0]!;
  gw.dispatch(first, session, "MESSAGE_CREATE", { id: "1", content: "before" });
  await gw.until(() => dispatches.some((d) => d.d?.content === "before"));

  gw.missed = [{ t: "MESSAGE_CREATE", d: { id: "2", content: "while away" } }];
  let resumed = false;
  gateway.on("resumed", () => (resumed = true));
  first.ws.terminate();
  await gw.until(() => resumed);

  const second = gw.connections[1]!;
  assert.match(second.path, /^\/resume\?/, "reconnects to resume_gateway_url");
  const resume = second.received.find((p) => p.op === 6);
  assert.deepEqual(resume.d, { token: "gw-token", session_id: session, seq: 2 });
  assert.equal(second.received.filter((p) => p.op === 2).length, 0, "no new identify");
  assert.deepEqual(dispatches.filter((d) => d.t === "MESSAGE_CREATE").map((d) => d.d.content), ["before", "while away"]);
});

test("a zombie connection (no heartbeat ack) is dropped and resumed", async () => {
  const { gateway, dispatches, ready } = start({ shardIds: [0], totalShards: 1 });
  await ready;
  await gw.until(() => dispatches.some((d) => d.t === "READY"));
  let resumed = false;
  gateway.on("resumed", () => (resumed = true));
  gw.ackHeartbeats = false;
  await gw.until(() => gw.connections.length === 2);
  gw.ackHeartbeats = true;
  await gw.until(() => resumed);
  assert.ok(gw.connections[1]!.received.some((p) => p.op === 6));
});

test("a presence set while the session is down is sent once it has resumed", async () => {
  // No heartbeats: a late ack would have it resume once more, on a third connection.
  gw.heartbeatInterval = 3_600_000;
  const { gateway, dispatches, ready } = start({ shardIds: [0], totalShards: 1, presence: { activity: "Counting sheep" } });
  await ready;
  await gw.until(() => dispatches.some((d) => d.t === "READY"));
  const first = gw.connections[0]!;
  assert.deepEqual(first.received.find((p) => p.op === 2).d.presence.activities, [{ name: "Custom Status", type: 4, state: "Counting sheep" }]);
  // Between connections: the old one is closed, the new one not yet opened.
  gateway.once("reconnecting", () => gateway.setPresence({ activity: "Napping" }));
  first.ws.terminate();
  await gw.until(() => gw.connections[1]?.received.some((p) => p.op === 3) ?? false);
  const second = gw.connections[1]!;
  assert.deepEqual(second.received.map((p) => p.op).filter((op) => op !== 1), [6, 3], "after the resume, once");
  assert.deepEqual(second.received.find((p) => p.op === 3).d.activities, [{ name: "Custom Status", type: 4, state: "Napping" }]);
  assert.equal(first.received.filter((p) => p.op === 3).length, 0);
  // Up again: a change is sent at once.
  gateway.setPresence({ activity: "Awake" });
  await gw.until(() => second.received.filter((p) => p.op === 3).length === 2);
});

test("a connection that never gets HELLO, or READY after identifying, is dropped and retried", async () => {
  gw.sendHello = false;
  const { gateway, dispatches, ready } = start({ shardIds: [0], totalShards: 1, handshakeTimeoutMs: 150 });
  let stalls = 0;
  gateway.on("stalled", () => stalls++);
  await ready;
  await gw.until(() => gw.connections.length === 2, 3000);
  assert.equal(stalls, 1);
  gw.sendHello = true;
  gw.answerIdentify = false;
  await gw.until(() => stalls === 2 && gw.connections.some((c) => c.received.some((p) => p.op === 2)), 3000);
  gw.answerIdentify = true;
  await gw.until(() => dispatches.some((d) => d.t === "READY"), 3000);
  assert.ok(gw.connections.length >= 3);
});

test("op 7 (reconnect) resumes; op 9 (invalid session, resumable) resumes", async () => {
  const { gateway, dispatches, ready } = start({ shardIds: [0], totalShards: 1 });
  await ready;
  await gw.until(() => dispatches.some((d) => d.t === "READY"));
  let resumes = 0;
  gateway.on("resumed", () => resumes++);
  gw.connections[0]!.send({ op: 7, d: null });
  await gw.until(() => resumes === 1);
  gw.connections[1]!.send({ op: 9, d: true });
  await gw.until(() => resumes === 2);
  assert.equal(identifies().length, 1);
});

test("a close that ends the session (4009) identifies again", async () => {
  const { dispatches, ready } = start({ shardIds: [0], totalShards: 1 });
  await ready;
  await gw.until(() => dispatches.some((d) => d.t === "READY"));
  gw.connections[0]!.ws.close(4009, "session timed out");
  await gw.until(() => dispatches.filter((d) => d.t === "READY").length === 2);
  assert.equal(identifies().length, 2);
  assert.equal(gw.connections[1]!.received.filter((p) => p.op === 6).length, 0);
});

test("fatal close codes (bad token, disallowed intents) stop the shard", async () => {
  const { gateway, dispatches, ready } = start({ shardIds: [0], totalShards: 1 });
  let fatal: number | null = null;
  gateway.on("fatal", (code: number) => (fatal = code));
  await ready;
  await gw.until(() => dispatches.some((d) => d.t === "READY"));
  gw.connections[0]!.ws.close(4014, "Disallowed intent(s)");
  await gw.until(() => fatal === 4014);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(gw.connections.length, 1, "no reconnect");
});

test("refuses to start without enough session starts left", async () => {
  fakeRest.handler = () => ({ body: { url: gw.url, shards: 2, session_start_limit: { total: 1000, remaining: 1, reset_after: 60000, max_concurrency: 1 } } });
  const { ready } = start();
  await assert.rejects(ready, /1 more gateway sessions/);
});

test("says how many identifies Discord allows today, and keeps a floor under them (minSessionsRemaining)", async () => {
  fakeRest.handler = () => ({ body: { url: gw.url, shards: 1, session_start_limit: { total: 1000, remaining: 99, reset_after: 60000, max_concurrency: 1 } } });
  const { gateway, ready } = start({ totalShards: 1, minSessionsRemaining: 100 });
  const limits: any[] = [];
  gateway.on("sessions", (limit: unknown) => limits.push(limit));
  await assert.rejects(ready, (error: unknown) => error instanceof SessionLimitError && error.limit.remaining === 99 && error.limit.resetAt > Date.now());
  assert.deepEqual(limits.map((l) => [l.remaining, l.total]), [[99, 1000]]);
  assert.equal(gw.connections.length, 0, "never connected");
});

test("mayIdentify: asked before every IDENTIFY, never before a RESUME; a no stops the shard (exhausted)", async () => {
  gw.answerIdentify = false;
  let asked = 0;
  const { gateway, ready } = start({ totalShards: 1, handshakeTimeoutMs: 50, mayIdentify: () => ++asked <= 3 });
  let exhausted = false;
  gateway.on("exhausted", () => (exhausted = true));
  await ready;
  // Discord never answers: each handshake times out and identifies again, until the fourth is refused.
  await gw.until(() => exhausted, 5000);
  assert.equal(identifies().length, 3);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(identifies().length, 3, "stopped for good");
  assert.equal(asked, 4);
});

test("the dispatch handler routes messages to bots and tracks installs", async () => {
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "mochi1", name: "mochi" });
  await directory.bind("mochi1", "100000000000000001", ["200000000000000001"]);
  const events: MessageEvent[] = [];
  const handle = gatewayHandler({ directory, dispatch: (e) => void events.push(e as MessageEvent) });
  const message = { id: snowflake(), channel_id: "200000000000000001", guild_id: "100000000000000001", author: { id: "300000000000000001", username: "ana" }, content: "hello" };
  await handle("MESSAGE_CREATE", message);
  assert.equal(events.length, 0, "nothing routes before READY names the app's user");
  await handle("READY", { user: { id: "999000000000000001" } });
  await handle("MESSAGE_CREATE", message);
  assert.deepEqual(events.map((e) => [e.bot, e.message.content]), [["mochi1", "hello"]]);

  await handle("GUILD_CREATE", { id: "100000000000000001", name: "Cafe" });
  assert.equal(directory.installed.get("100000000000000001"), "Cafe");
  await handle("GUILD_DELETE", { id: "100000000000000001", unavailable: true });
  assert.ok(directory.installed.has("100000000000000001"), "an outage isn't a removal");
  await handle("GUILD_DELETE", { id: "100000000000000001" });
  assert.ok(!directory.installed.has("100000000000000001"));

  // Its member count (the shared app's reach), and which channels came obfuscated (it can't view them), go to the
  // directory as the shared app's (null).
  const installs: unknown[][] = [];
  const seen: unknown[][] = [];
  const watching = Object.assign(directory, {
    guildInstalled: async (...args: unknown[]) => void installs.push(args),
    channelVisibility: async (...args: unknown[]) => void seen.push(args),
  });
  const watched = gatewayHandler({ directory: watching, dispatch: () => {} });
  const hidden = { id: "200000000000000002", guild_id: "100000000000000001", type: 0, name: "___hidden___", flags: 1 << 17 };
  await watched("GUILD_CREATE", { id: "100000000000000001", name: "Cafe", member_count: 42, channels: [hidden] });
  await watched("CHANNEL_UPDATE", { ...hidden, name: "staff", flags: 0 });
  assert.deepEqual(installs, [["100000000000000001", "Cafe", { memberCount: 42 }]]);
  assert.deepEqual(seen, [
    [null, { guild: "100000000000000001", complete: true, hidden: [hidden.id], visible: [] }],
    [null, { guild: "100000000000000001", complete: false, hidden: [], visible: [hidden.id] }],
  ]);
});

test("a person's DM goes where dmRoute says, once: to a bot that chats in DMs, to camel-builder (switching them there when their bot stopped), or nowhere with a note", async () => {
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "mochi1", name: "mochi" });
  await directory.upsertBot({ id: "rex1", name: "rex" });
  await directory.setManifest("mochi1", { dmChat: true });
  await directory.setManifest("rex1", {});
  const ANA = "300000000000000001", DM = "400000000000000001";
  const events: MessageEvent[] = [];
  const toBuilder: string[] = [];
  /** How each came to camel-builder (its <dm> block says so). */
  const vias: unknown[] = [];
  const counted: string[] = [];
  const notes: string[] = [];
  const claimed = new Set<string>();
  const handle = gatewayHandler({
    directory, dispatch: (e) => void events.push(e as MessageEvent), builder: (m, via) => { toBuilder.push(m.content); vias.push(via); }, dms: { add: (kind) => void counted.push(kind) },
    claim: async (key) => !claimed.has(key) && !!claimed.add(key),
    dmChat: {
      refused: async (channel, bot) => void notes.push(`${channel} ${bot} can't read replies`),
      switchTo: async (user, channel, to) => { notes.push(`${channel} ${user} to ${to}`); return directory.switchDm(user, to); },
    },
  });
  await handle("READY", { user: { id: "999000000000000001" } });
  const dm = (content: string, extra: object = {}) => ({ id: snowflake(), channel_id: DM, author: { id: ANA, username: "ana" }, content, ...extra });
  const replyTo = async (sender: string, content: string) => {
    const sent = snowflake();
    await directory.recordSent(sender, DM, sent);
    return dm(content, { message_reference: { message_id: sent } });
  };
  // Nobody switched: camel-builder, and when they wrote is kept.
  await handle("MESSAGE_CREATE", dm("make me a bot"));
  assert.deepEqual([toBuilder, events.length], [["make me a bot"], 0]);
  assert.ok((await directory.dmTalk(ANA))!.typedAt);
  // Talking to mochi: its event, addressed to it.
  await directory.switchDm(ANA, "mochi1");
  const toMochi = dm("hi mochi");
  await handle("MESSAGE_CREATE", toMochi);
  await handle("MESSAGE_CREATE", toMochi);
  assert.deepEqual(events.map((e) => [e.bot, e.guild, e.message.content, e.message.mentionsBot]), [["mochi1", null, "hi mochi", true]], "once, though it came twice");
  // A reply to rex, who doesn't chat in DMs: not sent, and camelBot says so, once.
  const toRex = await replyTo("rex1", "yes");
  await handle("MESSAGE_CREATE", toRex);
  await handle("MESSAGE_CREATE", toRex);
  assert.deepEqual([events.length, toBuilder.length, notes], [1, 1, [`${DM} rex1 can't read replies`]]);
  // A reply to camel-builder's message: camel-builder's, just that once; they still talk to mochi.
  await handle("MESSAGE_CREATE", await replyTo("@builder", "about that"));
  assert.deepEqual([toBuilder.at(-1), (await directory.dmTalk(ANA))!.to], ["about that", "mochi1"]);
  // mochi is paused: what they type goes to camel-builder, and they're switched there first.
  directory.paused.add("mochi1");
  await handle("MESSAGE_CREATE", dm("hello?"));
  assert.deepEqual([toBuilder.at(-1), notes.at(-1), (await directory.dmTalk(ANA))!.to], ["hello?", `${DM} ${ANA} to @builder`, "@builder"]);
  assert.equal(events.length, 1);
  assert.deepEqual(counted, ["to_builder", "to_bot_target", "reply_refused", "to_builder", "fallback", "to_builder"]);
  assert.deepEqual(vias, [{ via: "typed" }, { via: "reply" }, { via: "fallback", from: "mochi1" }]);
  // A bot's DM to the app (never a person's) goes nowhere.
  await handle("MESSAGE_CREATE", dm("beep", { author: { id: "999000000000000002", username: "other", bot: true } }));
  assert.deepEqual([events.length, toBuilder.length, counted.length], [1, 3, 6]);
});

test("GUILD_CREATE and GUILD_UPDATE keep a server's details for the team; failing to record one fails nothing else", async () => {
  const directory = new MemoryBotDirectory();
  const handle = gatewayHandler({ directory, dispatch: () => {} });
  const GUILD = "100000000000000001";
  // A big server's payload: its channels, roles and members come along, and only the details are kept.
  await handle("GUILD_CREATE", {
    id: GUILD, name: "Cafe", member_count: 1234, preferred_locale: "pt-BR", features: ["COMMUNITY", "NEWS", 7, "bad feature"], premium_tier: 2,
    owner_id: "300000000000000009", joined_at: "2026-10-01T12:00:00.000000+00:00", channels: [], roles: [], members: [{ user: { id: "1" } }], large: true,
  });
  assert.equal(directory.installed.get(GUILD), "Cafe");
  assert.deepEqual(directory.guildDetails.get(GUILD), {
    memberCount: 1234, locale: "pt-BR", features: ["COMMUNITY", "NEWS"], boostTier: 2, ownerId: "300000000000000009", joinedAt: new Date("2026-10-01T12:00:00Z"),
  });
  // GUILD_UPDATE: renamed, a new owner, language and boost level; no member count nor joined_at, so those stay.
  await handle("GUILD_UPDATE", { id: GUILD, name: "Café", preferred_locale: "en-US", features: [], premium_tier: 0, owner_id: "300000000000000010" });
  assert.equal(directory.installed.get(GUILD), "Café");
  assert.deepEqual(directory.guildDetails.get(GUILD), {
    memberCount: 1234, locale: "en-US", features: [], boostTier: 0, ownerId: "300000000000000010", joinedAt: new Date("2026-10-01T12:00:00Z"),
  });
  // Nonsense is left out, not stored; an unavailable server (an outage) isn't touched.
  await handle("GUILD_UPDATE", { id: GUILD, name: "Café", preferred_locale: "x".repeat(40), premium_tier: -1, owner_id: "nobody", member_count: 1.5 });
  assert.deepEqual(directory.guildDetails.get(GUILD)?.locale, "en-US");
  assert.equal(directory.guildDetails.get(GUILD)?.ownerId, "300000000000000010");
  await handle("GUILD_CREATE", { id: "100000000000000002", unavailable: true });
  assert.ok(!directory.installed.has("100000000000000002"));

  // A directory that can't record: the error goes to onError, and messages still route.
  const failing = new MemoryBotDirectory();
  await failing.upsertBot({ id: "mochi1", name: "mochi" });
  await failing.bind("mochi1", GUILD, ["200000000000000001"]);
  failing.guildInstalled = async () => { throw new Error("database down"); };
  const errors: unknown[] = [];
  const events: MessageEvent[] = [];
  const handled = gatewayHandler({ directory: failing, dispatch: (e) => void events.push(e as MessageEvent), onError: (error) => errors.push(error) });
  await handled("READY", { user: { id: "999000000000000001" } });
  await handled("GUILD_CREATE", { id: GUILD, name: "Cafe", member_count: 3 });
  // Nor does a payload that isn't a server: nothing is written, nothing thrown.
  for (const data of [null, "x", 7, { id: "not-an-id" }, { id: 100000000000000001 }]) await handled("GUILD_UPDATE", data);
  assert.deepEqual(errors.map((error) => (error as Error).message), ["database down"]);
  await handled("MESSAGE_CREATE", { id: snowflake(), channel_id: "200000000000000001", guild_id: GUILD, author: { id: "300000000000000001", username: "ana" }, content: "hello" });
  assert.deepEqual(events.map((e) => e.bot), ["mochi1"]);
});

test("a role that could let the app change its name, its own member update and GUILD_CREATE tell the directory (a refused name is tried again)", async () => {
  const GUILD = "100000000000000001";
  const SELF = "999000000000000001";
  const changes: unknown[][] = [];
  const directory = Object.assign(new MemoryBotDirectory(), { rolesChanged: async (...args: unknown[]) => void changes.push(args) });
  const handle = gatewayHandler({ directory, self: async () => SELF, dispatch: () => {} });
  // A role that now has Change Nickname (1 << 26) or Administrator (1 << 3); one with neither can't be what allows it.
  await handle("GUILD_ROLE_UPDATE", { guild_id: GUILD, role: { id: "700000000000000001", permissions: String((1n << 26n) | (1n << 10n)) } });
  await handle("GUILD_ROLE_UPDATE", { guild_id: GUILD, role: { id: "700000000000000002", permissions: String(1n << 3n) } });
  await handle("GUILD_ROLE_UPDATE", { guild_id: GUILD, role: { id: "700000000000000003", permissions: String(1n << 10n) } });
  await handle("GUILD_ROLE_UPDATE", { guild_id: GUILD, role: { id: "700000000000000004", permissions: "not a number" } });
  // The app's own member's roles; someone else's member update isn't it.
  await handle("GUILD_MEMBER_UPDATE", { guild_id: GUILD, user: { id: SELF }, roles: ["700000000000000001", "x"] });
  await handle("GUILD_MEMBER_UPDATE", { guild_id: GUILD, user: { id: "300000000000000001" }, roles: [] });
  // A new session's GUILD_CREATE (role changes made while it was away never come); GUILD_UPDATE isn't one.
  await handle("GUILD_CREATE", { id: GUILD, name: "Cafe" });
  await handle("GUILD_UPDATE", { id: GUILD, name: "Café" });
  assert.deepEqual(changes, [
    [GUILD, { role: "700000000000000001" }],
    [GUILD, { role: "700000000000000002" }],
    [GUILD, { roles: ["700000000000000001"] }],
    [GUILD, null],
  ]);
});

test("end to end: a gateway MESSAGE_CREATE becomes a bot's MessageEvent", async () => {
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "mochi1", name: "mochi" });
  await directory.bind("mochi1", "100000000000000001", []);
  const events: MessageEvent[] = [];
  const { gateway, dispatches, ready } = start({ shardIds: [0], totalShards: 1 });
  gateway.on("dispatch", gatewayHandler({ directory, dispatch: (e) => void events.push(e as MessageEvent) }));
  await ready;
  await gw.until(() => dispatches.some((d) => d.t === "READY"));
  const session = [...gw.sessions.keys()][0]!;
  gw.dispatch(gw.connections[0]!, session, "MESSAGE_CREATE", { id: snowflake(), channel_id: "200000000000000009", guild_id: "100000000000000001", author: { id: "300000000000000001", username: "ana" }, content: "mochi, hi" });
  await until(() => events.length === 1);
  assert.equal(events[0]!.bot, "mochi1");
  assert.equal(events[0]!.message.mentionsBot, true);
});
