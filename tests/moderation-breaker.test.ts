// The moderation breaker (src/discord/breaker.ts; `#guard` in src/discord/host.ts): a bot that bans or kicks more
// members than its limit in the window is refused every destructive action for the cool-off, with nothing sent to
// Discord, while everything else goes on working; calls made at once can't all pass; a retried event's done action is
// still skipped; another bot is untouched; and once the stop lifts the bot starts from zero. Against Discord faked at
// its HTTP boundary.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { MessageEvent } from "../src/types.ts";
import { BREAKER_DEFAULTS, DESTRUCTIVE, breakerLimits, breakerMessage, stoppedActions, type BreakerLimits } from "../src/discord/breaker.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, HostError, SendLimiter, moderationLimiter } from "../src/discord/host.ts";
import { SAFETY_DEFAULTS, type SafetyLimits } from "../src/shared/safety-limits.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";

const APP = "500000000000000001";
const ME = "500000000000000009";
const GUILD = "100000000000000001";
const BOUND = "200000000000000001";
const ANA = "300000000000000001";

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });
fake.handler = (req) => {
  const path = req.path.split("?")[0]!;
  if (req.method === "GET" && path === "/users/@me") return { body: { id: ME, username: "camel", bot: true } };
  if (/^\/guilds\/\d+\/(members|bans)\/\d+/.test(path)) return req.method === "GET" ? { body: { user: { id: ANA }, roles: [] } } : { status: 204 };
  if (req.method === "POST" && /^\/channels\/\d+\/messages$/.test(path)) return { body: { id: fake.nextId() } };
  return undefined;
};

let directory: MemoryBotDirectory;
beforeEach(async () => {
  fake.requests.length = 0;
  directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "mod1", name: "mod" });
  await directory.upsertBot({ id: "rex1", name: "rex" });
  await directory.bind("mod1", GUILD, [BOUND]);
  await directory.bind("rex1", GUILD, [BOUND]);
});

const LIMITS: BreakerLimits = { windowMin: 10, cooloffMin: 30, max: { members: 3, channels: 2, roles: 5, expressions: 10, events: 5, messages: 10, joins: 50, voice: 60, ranks: 60, erlc: 20 } };
const event = (bot = "mod1", delivery = snowflake()): MessageEvent => ({
  kind: "message", bot, guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(), delivery, message: { id: snowflake(), content: "!ban", mentionsBot: true },
});
const host = (e: MessageEvent = event(), logs: string[] = [], breaker: BreakerLimits = LIMITS, ownApp = false) => new DiscordBotHost({
  rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event: e, maxActionsPerEvent: 100, breaker, ownApp,
  capabilities: { moderation: true, roles: true }, moderationLimiter: new SendLimiter({ limit: 1000, windowMs: 60_000 }), log: (message) => logs.push(message),
});
const stopped = (e: unknown) => e instanceof HostError && /^camel bots stopped this bot's bans and kicks[^(]* for 30 more min \(until 20\d\d-.*Z\): more than 3 members banned or kicked in 10 minutes/.test(e.message);
const user = (n: number) => `3000000000000001${String(n).padStart(2, "0")}`;
const writes = () => fake.requests.filter((r) => r.method !== "GET");

test("past the limit of members banned or kicked, the bot's bans and kicks are refused for the cool-off; the rest works", async () => {
  const logs: string[] = [];
  // Three, over two events: at the limit, not past it.
  const first = host(event(), logs);
  await first.ban(GUILD, user(1), {});
  await first.kick(GUILD, user(2), { reason: "spam" });
  await host(event(), logs).ban(GUILD, user(3), {});
  assert.equal(await directory.breaker("mod1"), null);
  assert.equal(writes().length, 3);
  // The fourth trips it: refused before Discord is asked, taken back from the ledger, and said in the bot's logs.
  const h = host(event(), logs);
  await assert.rejects(h.ban(GUILD, user(4), {}), stopped);
  assert.equal(writes().length, 3);
  assert.equal(await directory.destroyed("mod1", ["ban", "kick"], 600_000), 3);
  const trip = await directory.breaker("mod1");
  assert.deepEqual([trip?.kind, trip?.count, trip?.max, trip?.guild], ["members", 4, 3, GUILD]);
  assert.ok(Math.abs(trip!.until.getTime() - Date.now() - 30 * 60_000) < 5_000);
  assert.equal(logs.filter((line) => line.startsWith("camel bots stopped")).length, 1);
  // While it is tripped: every destructive call, in any event, and the trip stays as it was.
  await assert.rejects(h.kick(GUILD, user(5), {}), stopped);
  await assert.rejects(host().ban(GUILD, user(6), {}), stopped);
  assert.equal((await directory.breaker("mod1"))!.until.getTime(), trip!.until.getTime());
  assert.equal(writes().length, 3);
  assert.equal(logs.filter((line) => line.startsWith("camel bots stopped")).length, 1, "logged by the trip, not by each refusal");
  // Everything else goes on: a timeout, an unban, a role, a message.
  await h.timeout(GUILD, user(5), 60, {});
  await h.unban(GUILD, user(1), {});
  await h.addRole(GUILD, user(5), "400000000000000001", {});
  await h.send(BOUND, "still here");
  assert.equal(writes().length, 7);
  // Another bot is its own.
  await host(event("rex1")).ban(GUILD, user(7), {});
  assert.equal(await directory.breaker("rex1"), null);
});

test("a retried event skips what its first run did, tripped or not; calls made at once can't all pass", async () => {
  const delivery = snowflake();
  const first = host(event("mod1", delivery));
  await first.ban(GUILD, user(1), {});
  // Six more at once, with room for two.
  const results = await Promise.allSettled([2, 3, 4, 5, 6, 7].map((n) => host().ban(GUILD, user(n), {})));
  assert.ok(results.filter((result) => result.status === "fulfilled").length <= 2);
  assert.ok(results.filter((result) => result.status === "rejected").every((result) => stopped((result as PromiseRejectedResult).reason)));
  assert.ok(await directory.breaker("mod1"));
  assert.ok(await directory.destroyed("mod1", ["ban", "kick"], 600_000) <= 3);
  // The same event again (its delivery): the ban it did is done, not refused, and not asked of Discord again.
  const before = writes().length;
  const retry = host(event("mod1", delivery));
  await retry.ban(GUILD, user(1), {});
  assert.equal(writes().length, before);
  assert.equal(retry.acted, true);
});

test("once the stop lifts (in time, or by hand) the bot starts from zero", async () => {
  for (const n of [1, 2, 3]) await host().kick(GUILD, user(n), {});
  await assert.rejects(host().kick(GUILD, user(4), {}), stopped);
  // Lifted now, as the documented SQL does: actions from before it don't count again.
  directory.breakers.get("mod1")!.until = new Date();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await directory.breaker("mod1"), null);
  assert.equal(await directory.destroyed("mod1", ["ban", "kick"], 600_000), 0);
  for (const n of [5, 6, 7]) await host().ban(GUILD, user(n), {});
  await assert.rejects(host().ban(GUILD, user(8), {}), stopped);
});

test("the limits: 20 members, 5 channels, 5 roles, 10 emojis and stickers, 5 scheduled events, 500 messages, 50 people added in 10 minutes and a 30 minute cool-off, each with an env override", async () => {
  assert.deepEqual(breakerLimits({}), { windowMin: 10, cooloffMin: 30, max: { members: 20, channels: 5, roles: 5, expressions: 10, events: 5, messages: 500, joins: 50, voice: 60, ranks: 60, erlc: 20 } });
  assert.deepEqual(breakerLimits({}), { ...BREAKER_DEFAULTS, max: { ...BREAKER_DEFAULTS.max } });
  assert.deepEqual(
    breakerLimits({ MODERATION_BREAKER_MEMBERS: "50", MODERATION_BREAKER_CHANNELS: "1", MODERATION_BREAKER_ROLES: "2", MODERATION_BREAKER_EXPRESSIONS: "3", MODERATION_BREAKER_EVENTS: "4", MODERATION_BREAKER_MESSAGES: "1000", MODERATION_BREAKER_JOINS: "5", MODERATION_BREAKER_COOLOFF_MIN: "120" }),
    { windowMin: 10, cooloffMin: 120, max: { members: 50, channels: 1, roles: 2, expressions: 3, events: 4, messages: 1000, joins: 5, voice: 60, ranks: 60, erlc: 20 } },
  );
  // Nonsense keeps the default: the breaker can't be turned off by a typo.
  assert.deepEqual(breakerLimits({ MODERATION_BREAKER_MEMBERS: "0", MODERATION_BREAKER_CHANNELS: "-3", MODERATION_BREAKER_MESSAGES: "lots", MODERATION_BREAKER_COOLOFF_MIN: "1.5" }), breakerLimits({}));
  // Bans and kicks are what the ledger has to count; nothing else of today's is destructive.
  assert.deepEqual(Object.entries(DESTRUCTIVE).filter(([, kind]) => kind === "members").map(([action]) => action), ["ban", "kick"]);
  for (const action of ["timeout", "untimeout", "unban", "addRole", "removeRole", "editRole", "deleteRole", "setPermissions", "addMember", "removeMember"]) assert.equal(DESTRUCTIVE[action], undefined, action);
  // People added to servers aren't destroyed, but pulling them in en masse stops the same way.
  assert.equal(DESTRUCTIVE.addToServer, "joins");
  // Deleting emojis, stickers and scheduled events the bot didn't make counts; its own don't.
  assert.deepEqual(Object.entries(DESTRUCTIVE).filter(([, kind]) => kind === "expressions" || kind === "events").map(([action]) => action), ["deleteServerEmoji", "deleteServerSticker", "deleteServerEvent"]);
  for (const action of ["deleteEmoji", "deleteSticker", "deleteScheduledEvent", "editScheduledEvent"]) assert.equal(DESTRUCTIVE[action], undefined, action);
  assert.match(stoppedActions(), /^bans and kicks/);
  const until = new Date(Date.now() + 90_000);
  assert.equal(breakerMessage({ kind: "members", count: 21, max: 20, guild: GUILD, until }, BREAKER_DEFAULTS),
    `camel bots stopped this bot's ${stoppedActions()} for 2 more min (until ${until.toISOString()}): more than 20 members banned or kicked in 10 minutes, its limit against runaway bots. Everything else still works (messages, timeouts, roles). Its owner can raise the limit for this bot in its settings (Safety limits)`);
  // With the defaults, a bot's twentieth ban passes and its twenty-first doesn't.
  for (let n = 1; n <= 20; n++) await host(event(), [], BREAKER_DEFAULTS, true).ban(GUILD, user(n), {});
  await assert.rejects(host(event(), [], BREAKER_DEFAULTS, true).ban(GUILD, user(21), {}), /more than 20 members banned or kicked in 10 minutes/);
});

// Its owner's safety limits (src/shared/safety-limits.ts; Settings → Safety limits): this bot's alone.
const own = (limits: Partial<Omit<SafetyLimits, "breaker">> & { breaker?: Partial<SafetyLimits["breaker"]> }): SafetyLimits =>
  ({ ...SAFETY_DEFAULTS, ...limits, breaker: { ...SAFETY_DEFAULTS.breaker, ...limits.breaker } });

test("a bot whose owner raised its breaker limit goes on to that limit; another bot keeps the node's", async () => {
  // Raised past the default (20) is what counts: the test node's limit is 3.
  directory.safety.set("mod1", own({ breaker: { members: 21 } }));
  for (let n = 1; n <= 21; n++) await host(event(), [], LIMITS, true).ban(GUILD, user(n), {});
  await assert.rejects(host(event(), [], LIMITS, true).ban(GUILD, user(22), {}), (e: unknown) => e instanceof HostError && /more than 21 members banned or kicked in 10 minutes.*Its owner can raise the limit for this bot in its settings \(Safety limits\)$/.test(e.message));
  assert.deepEqual([(await directory.breaker("mod1"))?.max, (await directory.breaker("mod1"))?.count], [21, 22]);
  // rex has no limits of its own: the node's 3.
  for (let n = 1; n <= 3; n++) await host(event("rex1")).ban(GUILD, user(n), {});
  await assert.rejects(host(event("rex1")).ban(GUILD, user(4), {}), stopped);
  // A kind its owner didn't raise stays the node's, even below the default (an env override lowered it for everyone).
  directory.breakers.get("rex1")!.until = new Date();
  await new Promise((resolve) => setTimeout(resolve, 5));
  directory.safety.set("rex1", own({ breaker: { channels: 25 } }));
  for (let n = 1; n <= 3; n++) await host(event("rex1")).ban(GUILD, user(n + 10), {});
  await assert.rejects(host(event("rex1")).ban(GUILD, user(14), {}), stopped);
});

const rated = (limiter: SendLimiter, e: MessageEvent = event(), deadline?: number, more: { ownApp?: boolean; moderationWaitMs?: () => number } = {}) => new DiscordBotHost({
  rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event: e, maxActionsPerEvent: 400, breaker: LIMITS,
  capabilities: { moderation: true, roles: true }, moderationLimiter: limiter, ...(deadline ? { deadline } : {}), ...more,
});

test("a bot whose owner raised its moderation rate goes on past 120 a minute, to its own; the refusal says where to raise it", async () => {
  const limiter = moderationLimiter();
  const role = "400000000000000001";
  directory.safety.set("mod1", own({ queue: false }));
  for (let i = 0; i < 120; i++) await rated(limiter).addRole(GUILD, user(i % 50), role, {});
  await assert.rejects(rated(limiter).addRole(GUILD, user(1), role, {}),
    (e: unknown) => e instanceof HostError && /^slow down: a bot can make 120 moderation and role actions per 60 s \(its owner can raise this for the bot, or have actions wait for room instead, in its settings: Safety limits\)$/.test(e.message));
  directory.safety.set("mod1", own({ moderationPerMinute: 240, queue: false }));
  for (let i = 120; i < 240; i++) await rated(limiter).addRole(GUILD, user(i % 50), role, {});
  await assert.rejects(rated(limiter).setNickname(GUILD, user(1), "x", {}), /slow down: a bot can make 240 moderation and role actions per 60 s/);
  // rex: 120, as everyone.
  for (let i = 0; i < 120; i++) await rated(limiter, event("rex1")).addRole(GUILD, user(i % 50), role, {});
  await assert.rejects(rated(limiter, event("rex1")).addRole(GUILD, user(1), role, {}), /a bot can make 120 moderation/);
});

test("a bot's moderation rate is held to its app's ceiling when it is read, and a raise never lowers it below the default", async () => {
  const role = "400000000000000001";
  const full = (taken: number) => {
    const limiter = moderationLimiter();
    for (let i = 0; i < taken; i++) limiter.take("mod1", 1000);
    return limiter;
  };
  directory.safety.set("mod1", own({ moderationPerMinute: 1000, queue: false }));
  // Set on its own app: 1,000 there, 300 once it is on the shared one, with the row left as it is.
  await assert.rejects(rated(full(1000), event(), undefined, { ownApp: true }).addRole(GUILD, user(1), role, {}), /a bot can make 1000 moderation/);
  await rated(full(999), event(), undefined, { ownApp: true }).addRole(GUILD, user(1), role, {});
  await assert.rejects(rated(full(300)).addRole(GUILD, user(1), role, {}), /a bot can make 300 moderation/);
  await rated(full(299)).addRole(GUILD, user(1), role, {});
  assert.equal((await directory.safetyLimits("mod1"))!.moderationPerMinute, 1000);
  // A rate stored when the default was lower: still the default.
  directory.safety.set("mod1", own({ moderationPerMinute: 30, queue: false }));
  await rated(full(119)).addRole(GUILD, user(1), role, {});
  await assert.rejects(rated(full(120)).addRole(GUILD, user(1), role, {}), /a bot can make 120 moderation/);
});

test("a moderation refusal says only what its owner can still change", async () => {
  const role = "400000000000000001";
  const refusal = async (limits: Partial<SafetyLimits>, taken: number, ownApp = false) => {
    directory.safety.set("mod1", own(limits));
    const limiter = moderationLimiter();
    for (let i = 0; i < taken; i++) limiter.take("mod1", 1000);
    return rated(limiter, event(), undefined, { ownApp }).addRole(GUILD, user(1), role, {}).then(() => "", (e: Error) => e.message);
  };
  const out = "; this one couldn't wait for room, with its event nearly out of time or others waiting";
  assert.equal(await refusal({ queue: true }, 120), `slow down: a bot can make 120 moderation and role actions per 60 s${out} (its owner can raise this for the bot, in its settings: Safety limits)`);
  assert.equal(await refusal({ moderationPerMinute: 300, queue: true }, 300), `slow down: a bot can make 300 moderation and role actions per 60 s${out} (the most on the camel app: 1000 on its own Discord app)`);
  assert.equal(await refusal({ moderationPerMinute: 300, queue: false }, 300), "slow down: a bot can make 300 moderation and role actions per 60 s (its owner can have actions wait for room instead, in its settings: Safety limits) (the most on the camel app: 1000 on its own Discord app)");
  assert.equal(await refusal({ moderationPerMinute: 1000, queue: true }, 1000, true), `slow down: a bot can make 1000 moderation and role actions per 60 s${out}`);
});

test("with no limits of its own, a bot's moderation action past the rate waits for room", async () => {
  const limiter = new SendLimiter({ limit: 2, windowMs: 400, what: "moderation and role actions" });
  const role = "400000000000000001";
  const h = rated(limiter, event(), Date.now() + 60_000);
  await h.addRole(GUILD, user(1), role, {});
  await h.addRole(GUILD, user(2), role, {});
  const started = Date.now();
  await h.addRole(GUILD, user(3), role, {});
  assert.ok(Date.now() - started >= 250, `waited ${Date.now() - started} ms`);
});

test("a waiting moderation action gives up when it may no longer wait, without holding its event until its room comes", async () => {
  const limiter = new SendLimiter({ limit: 1, windowMs: 60_000, what: "moderation and role actions" });
  const role = "400000000000000001";
  await rated(limiter).addRole(GUILD, user(1), role, {});
  // Room in a minute, with the event's 60 s not enough for it: at once.
  let started = Date.now();
  await assert.rejects(rated(limiter, event(), Date.now() + 30_000).addRole(GUILD, user(2), role, {}), /couldn't wait for room/);
  assert.ok(Date.now() - started < 200, `took ${Date.now() - started} ms`);
  // Someone comes to wait behind it: it gives way as it waits.
  let waiting = 0;
  const h = rated(limiter, event(), Date.now() + 120_000, { moderationWaitMs: () => (waiting ? 0 : Infinity) });
  started = Date.now();
  const refused = assert.rejects(h.addRole(GUILD, user(2), role, {}), /couldn't wait for room/);
  setTimeout(() => { waiting = 1; }, 100);
  await refused;
  assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
});

test("with queue on, and only then, a moderation action past the rate waits for room while the event has time, instead of failing", async () => {
  const limiter = new SendLimiter({ limit: 2, windowMs: 400, what: "moderation and role actions" });
  const role = "400000000000000001";
  directory.safety.set("mod1", own({ moderationPerMinute: 2, queue: false }));
  const h = rated(limiter, event(), Date.now() + 60_000);
  await h.addRole(GUILD, user(1), role, {});
  await h.addRole(GUILD, user(2), role, {});
  await assert.rejects(h.addRole(GUILD, user(3), role, {}), /slow down: a bot can make 2 moderation and role actions per 0.4 s/);
  directory.safety.set("mod1", own({ moderationPerMinute: 2, queue: true }));
  const queued = rated(limiter, event(), Date.now() + 60_000);
  const started = Date.now();
  await queued.addRole(GUILD, user(3), role, {});
  await queued.setNickname(GUILD, user(4), "a", {});
  assert.ok(Date.now() - started >= 250, `waited ${Date.now() - started} ms`);
  // Without time left in the event (no deadline), it can't wait: refused as before.
  await assert.rejects(rated(limiter).addRole(GUILD, user(5), role, {}), /slow down/);
});
