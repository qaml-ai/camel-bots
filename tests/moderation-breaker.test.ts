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
import { DiscordBotHost, HostError, SendLimiter } from "../src/discord/host.ts";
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

const LIMITS: BreakerLimits = { windowMin: 10, cooloffMin: 30, max: { members: 3, channels: 2, roles: 5, messages: 10, joins: 50, voice: 60 } };
const event = (bot = "mod1", delivery = snowflake()): MessageEvent => ({
  kind: "message", bot, guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(), delivery, message: { id: snowflake(), content: "!ban", mentionsBot: true },
});
const host = (e: MessageEvent = event(), logs: string[] = [], breaker: BreakerLimits = LIMITS) => new DiscordBotHost({
  rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event: e, maxActionsPerEvent: 100, breaker,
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

test("the limits: 20 members, 5 channels, 5 roles, 500 messages, 50 people added in 10 minutes and a 30 minute cool-off, each with an env override", async () => {
  assert.deepEqual(breakerLimits({}), { windowMin: 10, cooloffMin: 30, max: { members: 20, channels: 5, roles: 5, messages: 500, joins: 50, voice: 60 } });
  assert.deepEqual(breakerLimits({}), { ...BREAKER_DEFAULTS, max: { ...BREAKER_DEFAULTS.max } });
  assert.deepEqual(
    breakerLimits({ MODERATION_BREAKER_MEMBERS: "50", MODERATION_BREAKER_CHANNELS: "1", MODERATION_BREAKER_ROLES: "2", MODERATION_BREAKER_MESSAGES: "1000", MODERATION_BREAKER_JOINS: "5", MODERATION_BREAKER_COOLOFF_MIN: "120" }),
    { windowMin: 10, cooloffMin: 120, max: { members: 50, channels: 1, roles: 2, messages: 1000, joins: 5, voice: 60 } },
  );
  // Nonsense keeps the default: the breaker can't be turned off by a typo.
  assert.deepEqual(breakerLimits({ MODERATION_BREAKER_MEMBERS: "0", MODERATION_BREAKER_CHANNELS: "-3", MODERATION_BREAKER_MESSAGES: "lots", MODERATION_BREAKER_COOLOFF_MIN: "1.5" }), breakerLimits({}));
  // Bans and kicks are what the ledger has to count; nothing else of today's is destructive.
  assert.deepEqual(Object.entries(DESTRUCTIVE).filter(([, kind]) => kind === "members").map(([action]) => action), ["ban", "kick"]);
  for (const action of ["timeout", "untimeout", "unban", "addRole", "removeRole", "editRole", "deleteRole", "setPermissions", "addMember", "removeMember"]) assert.equal(DESTRUCTIVE[action], undefined, action);
  // People added to servers aren't destroyed, but pulling them in en masse stops the same way.
  assert.equal(DESTRUCTIVE.addToServer, "joins");
  assert.match(stoppedActions(), /^bans and kicks/);
  const until = new Date(Date.now() + 90_000);
  assert.equal(breakerMessage({ kind: "members", count: 21, max: 20, guild: GUILD, until }, BREAKER_DEFAULTS),
    `camel bots stopped this bot's ${stoppedActions()} for 2 more min (until ${until.toISOString()}): more than 20 members banned or kicked in 10 minutes, its limit against runaway bots. Everything else still works (messages, timeouts, roles)`);
  // With the defaults, a bot's twentieth ban passes and its twenty-first doesn't.
  for (let n = 1; n <= 20; n++) await host(event(), [], BREAKER_DEFAULTS).ban(GUILD, user(n), {});
  await assert.rejects(host(event(), [], BREAKER_DEFAULTS).ban(GUILD, user(21), {}), /more than 20 members banned or kicked in 10 minutes/);
});
