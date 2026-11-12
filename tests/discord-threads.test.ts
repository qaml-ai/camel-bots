import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { MessageEvent } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { gatewayHandler } from "../src/discord/gateway.ts";
import { DiscordBotHost, HostError, SendLimiter } from "../src/discord/host.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";

const GUILD = "100000000000000001";
const BOUND = "200000000000000001";
const OTHER = "200000000000000002";
const T1 = "250000000000000001";
const T2 = "250000000000000002";
const T3 = "250000000000000003";

const fake = await new FakeRest().start();
after(() => fake.stop());
beforeEach(() => {
  fake.requests.length = 0;
  fake.handler = () => undefined;
});
const rest = new DiscordRest({ token: "t", baseUrl: fake.url });

test("the gateway's channel and thread events fill the map without any REST call", async () => {
  const threads = new ThreadMap({ rest });
  threads.observe("GUILD_CREATE", { id: GUILD, channels: [{ id: BOUND, type: 0, parent_id: "900000000000000001" }], threads: [{ id: T1, type: 11, parent_id: BOUND }] });
  threads.observe("THREAD_CREATE", { id: T2, type: 12, parent_id: OTHER });
  threads.observe("THREAD_LIST_SYNC", { guild_id: GUILD, threads: [{ id: T3, type: 10, parent_id: BOUND }] });
  threads.observe("CHANNEL_CREATE", { id: OTHER, type: 0 });
  assert.equal(await threads.parentOf(T1), BOUND);
  assert.equal(await threads.parentOf(T2), OTHER);
  assert.equal(await threads.parentOf(T3), BOUND);
  assert.equal(await threads.parentOf(BOUND), null, "a channel's category isn't a thread parent");
  assert.equal(await threads.parentOf(OTHER), null);
  threads.observe("THREAD_DELETE", { id: T1, parent_id: BOUND, type: 11 });
  fake.handler = () => ({ status: 404, body: { code: 10003, message: "Unknown Channel" } });
  assert.equal(await threads.parentOf(T1), null);
  assert.deepEqual(fake.requests.map((r) => r.path), [`/channels/${T1}`], "only the deleted thread was looked up");
});

test("REST fallback: concurrent lookups share a request; 403/404s are cached per bot for 60 seconds", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const threads = new ThreadMap({ rest });
  const parent = (channel: string, bot = "fallback") => threads.parentOf(channel, rest, undefined, bot);
  fake.handler = () => ({ delayMs: 50, body: { id: T1, type: 11, parent_id: BOUND } });
  assert.deepEqual(await Promise.all([parent(T1), parent(T1), parent(T1)]), [BOUND, BOUND, BOUND]);
  assert.equal(fake.requests.length, 1);
  fake.handler = () => ({ status: 403, body: { code: 50001, message: "Missing Access" } });
  assert.equal(await parent(T2), null);
  fake.handler = () => ({ body: { id: T2, type: 11, parent_id: BOUND } });
  assert.equal(await parent(T2), null, "the refusal is remembered for this bot");
  assert.equal(fake.requests.length, 2);
  t.mock.timers.tick(60_000);
  assert.equal(await parent(T2), BOUND, "access granted later is seen after the cache expires");
  fake.handler = () => ({ status: 404, body: { code: 10003 } });
  assert.equal(await parent(T3), null);
  fake.handler = () => ({ body: { id: T3, type: 11, parent_id: BOUND } });
  assert.equal(await parent(T3, "another-bot"), BOUND, "another bot has its own refusal cache");
});

test("the map is bounded", async () => {
  const threads = new ThreadMap({ max: 2 });
  threads.observe("THREAD_CREATE", { id: T1, type: 11, parent_id: BOUND });
  threads.observe("THREAD_CREATE", { id: T2, type: 11, parent_id: BOUND });
  threads.observe("THREAD_CREATE", { id: T3, type: 11, parent_id: BOUND });
  assert.equal(threads.size, 2);
  assert.equal(await threads.parentOf(T1), null, "the oldest went first (and there is no REST to ask)");
  assert.equal(await threads.parentOf(T3), BOUND);
});

test("a gateway message in a thread under a bound channel reaches the bot, which can send there", async () => {
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: "mochi1", name: "mochi" });
  await directory.bind("mochi1", GUILD, [BOUND]);
  const threads = new ThreadMap({ rest });
  const events: MessageEvent[] = [];
  const handle = gatewayHandler({ directory, threads, dispatch: (e) => void events.push(e as MessageEvent) });
  await handle("READY", { user: { id: "999000000000000001" } });
  await handle("THREAD_CREATE", { id: T1, type: 11, parent_id: BOUND, guild_id: GUILD });
  await handle("MESSAGE_CREATE", { id: snowflake(), channel_id: T1, guild_id: GUILD, author: { id: "300000000000000001", username: "ana" }, content: "in a thread" });
  assert.deepEqual(events.map((e) => [e.bot, e.channel]), [["mochi1", T1]]);
  assert.equal(events[0]!.parent, BOUND);
  assert.equal(fake.requests.length, 0);

  const schedule = { kind: "schedule", bot: "mochi1", name: "tick", guild: null, channel: null, user: null, at: Date.now(), scheduledAt: Date.now(), firedAt: Date.now() } as const;
  const host = new DiscordBotHost({ rest, applicationId: "500000000000000001", directory, limiter: new SendLimiter(), event: schedule, threads });
  await host.send(T1, "into the thread");
  threads.observe("THREAD_CREATE", { id: T2, type: 11, parent_id: OTHER });
  await assert.rejects(host.send(T2, "a thread of another channel"), HostError);
  // The refusal looked the thread up only to name it.
  assert.deepEqual(fake.requests.map((r) => `${r.method} ${r.path}`), [`POST /channels/${T1}/messages`, `GET /channels/${T2}`]);
});
