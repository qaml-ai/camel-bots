// Discord's invalid requests (src/discord/invalid-requests.ts): what counts, a node's minute (flushDiscordRequests), the
// watcher's discord_invalid_requests per AZ, and the guard that keeps a bot and the address under Discord's limit, with
// the host's lookups taking room before they go out. Discord faked at its HTTP boundary; on Postgres.
import { test, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import type { MessageEvent } from "../src/types.ts";
import { DiscordApiError, DiscordHeldError, DiscordRest, RateLimitedError } from "../src/discord/rest.ts";
import {
  ADDRESS_INVALID_MAX, BOT_INVALID_MAX, DISCORD_INVALID_WINDOW_MIN, NODE_INVALID_MAX, NODE_INVALID_SOFT, OFFENDER_MIN, addressInvalid, noteDiscordResponse,
  resetDiscordGuard, setDiscordPeers, takeDiscordResponses,
} from "../src/discord/invalid-requests.ts";
import { Outbound } from "../src/app/outbound.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, SendLimiter } from "../src/discord/host.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { flushDiscordRequests } from "../src/ops/events.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { CHECK_CLASS, classOf, detect, fixFor } from "../src/ops/watcher.ts";
import { FakeRest, snowflake } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0 });
const limited = (scope: string) => ({ status: 429, headers: { "x-ratelimit-scope": scope, "retry-after": "0" }, body: { retry_after: 0, message: "You are being rate limited." } });

beforeEach(async () => {
  await db.query("delete from ops_events");
  takeDiscordResponses();
  resetDiscordGuard();
  fake.requests.length = 0;
  fake.handler = () => undefined;
});

test("401, 403 and 429s count, by route; a shared 429 and every other answer don't, and none changes what the caller gets", async () => {
  const answers = [
    { body: { id: "1" } }, { status: 404, body: { code: 10003, message: "Unknown Channel" } },
    { status: 401, body: { code: 0, message: "401: Unauthorized" } }, { status: 403, body: { code: 50013, message: "Missing Permissions" } },
    limited("user"), limited("global"), limited("shared"),
  ];
  fake.handler = () => answers.shift();
  await rest.get("/channels/1");
  await assert.rejects(rest.get("/channels/2"), (e: unknown) => e instanceof DiscordApiError && e.status === 404);
  await assert.rejects(rest.get("/channels/3"), (e: unknown) => e instanceof DiscordApiError && e.status === 401);
  await assert.rejects(rest.post("/channels/4/messages", { body: {} }), (e: unknown) => e instanceof DiscordApiError && e.status === 403);
  for (const id of [5, 6, 7]) await assert.rejects(rest.post(`/channels/${id}/messages`, { body: {} }), RateLimitedError);
  assert.deepEqual(takeDiscordResponses(), {
    responses: 7, invalid: 4, unauthorized: 1, forbidden: 1, limited: 2, sharedLimited: 1,
    routes: { "GET /channels/:id": 1, "POST /channels/:id/messages": 3 }, held: 0, botHeld: 0,
  });
  assert.equal(takeDiscordResponses().responses, 0);
});

test("a retried 429 counts each time Discord answered it", async () => {
  const retrying = new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 2 });
  const answers = [limited("user"), limited("user"), { body: { id: "1" } }];
  fake.handler = () => answers.shift();
  await retrying.get("/channels/1");
  const counts = takeDiscordResponses();
  assert.deepEqual([counts.responses, counts.limited], [3, 2]);
});

test("a node logs every minute, zero too, and writes an event only when any counted", async () => {
  const lines: string[] = [];
  const log = mock.method(console, "log", (line: string) => { lines.push(line); });
  try {
    await flushDiscordRequests(db, "n1", "us-west-2a");
    fake.handler = () => ({ status: 403, body: { code: 50013, message: "Missing Permissions" } });
    await assert.rejects(rest.get("/channels/1"));
    await flushDiscordRequests(db, "n1", "us-west-2a");
  } finally { log.mock.restore(); }
  const said = lines.map(line => JSON.parse(line)).filter(line => line.type === "discord_invalid_requests");
  assert.deepEqual(said.map(line => [line.node, line.az, line.invalid]), [["n1", "us-west-2a", 0], ["n1", "us-west-2a", 1]]);
  const { rows } = await db.query("select node, detail from ops_events where kind = 'discord_invalid_requests'");
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].node, rows[0].detail.az, rows[0].detail.forbidden, rows[0].detail.routes], ["n1", "us-west-2a", 1, { "GET /channels/:id": 1 }]);
});

test("the watcher's finding: 2,000 in 10 minutes from one AZ, each AZ apart, older ones not counted", async () => {
  const minute = (az: string | null, invalid: number, ago = "1 minute") => db.query(
    "insert into ops_events (kind, detail, at) values ('discord_invalid_requests', $1, now() - $2::interval)",
    [JSON.stringify({ az, invalid, unauthorized: 0, forbidden: invalid, limited: 0, routes: { "PUT /guilds/:id/bans/:id": invalid - 1, "GET /channels/:id": 1 } }), ago]);
  const found = async () => (await detect(db)).filter(finding => finding.check === "discord_invalid_requests");
  await minute("us-west-2a", 1_000);
  await minute("us-west-2a", 999, "9 minutes");
  await minute("us-west-2b", 1_500);
  await minute("us-west-2a", 5_000, "11 minutes");
  assert.deepEqual(await found(), []);
  await minute("us-west-2a", 1);
  const [one, ...rest] = await found();
  assert.deepEqual(rest, []);
  assert.equal(one!.key, "discord_invalid_requests:us-west-2a");
  assert.equal(one!.summary, "Discord's invalid requests from us-west-2a: 2000 in 10 min, against its limit of 10000 per address (401: 0, 403: 2000, 429: 0); most on PUT /guilds/:id/bans/:id");
  assert.equal(classOf(one!), "platform_fault");
  assert.equal(CHECK_CLASS.discord_invalid_requests, "platform_fault");
  assert.equal(fixFor("discord_invalid_requests", one!.detail!), "scripts/ops.ts errors --since 1h");
  // No AZ (not on ECS): together, as one address.
  await minute(null, 2_000);
  assert.ok((await found()).some(finding => finding.key === "discord_invalid_requests:unknown"));
});

// The guard.

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const BOUND = "200000000000000001";
const directory = new MemoryBotDirectory();
for (const bot of ["mochi1", "rex1"]) {
  await directory.upsertBot({ id: bot, name: bot });
  await directory.bind(bot, GUILD, [BOUND]);
}
const event = (bot: string): MessageEvent => ({
  kind: "message", bot, guild: GUILD, channel: "200000000000000002", user: { id: "300000000000000001", name: "Ana" }, at: Date.now(),
  message: { id: snowflake(), content: "hi", mentionsBot: true },
});
// Past Discord's 50 a second, so hundreds of lookups take no time here.
const fast = new DiscordRest({ token: "t", baseUrl: fake.url, maxRetries: 0, globalPerSecond: 100_000 });
const host = (bot: string, limiter = new SendLimiter({ limit: 10_000 })) =>
  new DiscordBotHost({ rest: fast, applicationId: APP, directory, limiter, event: event(bot), threads: new ThreadMap(), capabilities: { channels: true } });
const hidden = () => ({ status: 403, body: { code: 50001, message: "Missing Access" } });
const looked = () => fake.requests.filter(req => req.method === "GET").length;

test("a handler sending to channels it can't see is cut off before Discord: at its event's actions, one at a time or all at once, then at its window", async () => {
  fake.handler = hidden;
  // Each id is asked about once (the thread check), its refusal remembered for the not-added words; each 403 keeps an action.
  const said: string[] = [];
  const one = host("mochi1");
  for (let i = 0; i < 300; i++) await one.send(snowflake(), "hi").catch((error: Error) => said.push(error.message));
  assert.equal(looked(), 200);
  assert.equal(said.length, 300);
  assert.match(said[199]!, /isn't added to channel/);
  assert.match(said[200]!, /at most 200 Discord actions per event/);
  assert.ok(said.slice(200).every(message => /at most 200 Discord actions per event/.test(message)));
  // All at once: lookups out count against the event's actions while they are.
  fake.requests.length = 0;
  const many = host("rex1");
  const results = await Promise.allSettled(Array.from({ length: 300 }, () => many.send(snowflake(), "hi")));
  assert.equal(looked(), 200);
  assert.ok(results.every(result => result.status === "rejected"));
  // Across events: the 403s keep their slots in the bot's window (200 a 10 s), so its next event asks Discord nothing.
  fake.requests.length = 0;
  const limiter = new SendLimiter();
  await Promise.allSettled(Array.from({ length: 250 }, () => host("mochi1", limiter).send(snowflake(), "hi")));
  assert.equal(looked(), 200);
  await assert.rejects(host("mochi1", limiter).send(snowflake(), "hi"), /slow down: a bot can make 200 Discord actions per 10 s/);
  assert.equal(looked(), 200);
});

test("a lookup that worked gives its room back: posting in threads the map doesn't know yet costs one action each", async () => {
  fake.handler = req => req.method === "GET" ? { body: { id: req.path.split("/")[2], type: 11, parent_id: BOUND } } : undefined;
  const limiter = new SendLimiter({ limit: 2 });
  const h = host("mochi1", limiter);
  await h.send(snowflake(), "one");
  await h.send(snowflake(), "two");
  assert.deepEqual(fake.requests.map(req => req.method), ["GET", "POST", "GET", "POST"]);
  await assert.rejects(h.send(snowflake(), "three"), /slow down/);
  assert.equal(fake.requests.length, 4, "past its window, not even the lookup goes out");
});

test("getChannel and the calls that read a channel to act on it take the same room: hidden ids stop at the window", async () => {
  fake.handler = hidden;
  const h = host("mochi1", new SendLimiter({ limit: 10 }));
  const said = await Promise.allSettled(Array.from({ length: 300 }, () => h.getChannel(snowflake())));
  assert.equal(looked(), 10);
  assert.ok(said.every(result => result.status === "rejected"));
  assert.match(String((said.at(-1) as PromiseRejectedResult).reason), /slow down/);
});

test("a burst queued at once is checked again as each goes out: past a bot's ceiling, the queue's rest isn't sent", async () => {
  for (let i = 0; i < BOT_INVALID_MAX - 5; i++) noteDiscordResponse(403, null, "GET /channels/1", "mochi1");
  fake.handler = hidden;
  // Discord's 50 a second: the first 50 go out at once, the rest wait their turn, and by then the count is full.
  const results = await Promise.allSettled(Array.from({ length: 150 }, () => rest.get(`/channels/${snowflake()}`, { who: () => "mochi1" })));
  assert.ok(fake.requests.length >= 5 && fake.requests.length <= 60, `${fake.requests.length} sent`);
  assert.equal(results.filter(result => result.status === "rejected" && result.reason instanceof DiscordHeldError).length, 150 - fake.requests.length);
});

test("a bot past 1,000 refused requests in 10 minutes is held, with no request and its limit hit; another bot isn't; it goes again as they age out", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  takeLimitHits();
  for (let i = 0; i < BOT_INVALID_MAX - 1; i++) noteDiscordResponse(403, null, "GET /channels/1", "mochi1");
  // The thousandth, through the host: its requests are counted as the bot's.
  fake.handler = hidden;
  await assert.rejects(host("mochi1").send(snowflake(), "hi"), /isn't added to channel/);
  fake.handler = () => undefined;
  fake.requests.length = 0;
  await assert.rejects(host("mochi1").send(BOUND, "hi"), (error: unknown) => error instanceof DiscordHeldError && error.scope === "bot" && /refused 1000 of this bot's requests/.test(error.message));
  assert.equal(fake.requests.length, 0);
  await host("rex1").send(BOUND, "hi");
  assert.equal(fake.requests.length, 1);
  assert.equal(takeDiscordResponses().botHeld, 1);
  assert.deepEqual(takeLimitHits().filter(hit => hit.limit === "discord_refusals").map(hit => [hit.bot, hit.value, hit.n]), [["mochi1", BOT_INVALID_MAX, 1]]);
  t.mock.timers.tick(DISCORD_INVALID_WINDOW_MIN * 60_000 + 10_000);
  await host("mochi1").send(BOUND, "again");
  assert.equal(fake.requests.length, 2);
});

test("a node's own ceiling: at 1,500 every request but an interaction's and the gateway's fails at once, and all go again as the count falls", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  for (let i = 0; i < NODE_INVALID_MAX - 1; i++) noteDiscordResponse(403, null, "GET /channels/1");
  await rest.get("/channels/1");
  fake.handler = hidden;
  await assert.rejects(rest.get("/channels/2"), DiscordApiError);
  fake.handler = () => undefined;
  await assert.rejects(rest.post("/channels/1/messages", { body: {} }), (error: unknown) => error instanceof DiscordHeldError && error.scope === "address" && /Requests go again within a few minutes/.test(error.message));
  await assert.rejects(rest.get("/guilds/1/members/2", { who: () => "rex1" }), DiscordHeldError);
  // A persona's webhook is a bot's message like any other.
  await assert.rejects(rest.post("/webhooks/7/persona-token", { body: {}, auth: false, ownWebhook: true }), DiscordHeldError);
  assert.equal(fake.requests.length, 2);
  await rest.post("/interactions/1/interaction-token/callback", { body: { type: 5 }, auth: false });
  await rest.patch(`/webhooks/${APP}/interaction-token/messages/@original`, { body: {}, auth: false });
  await rest.get("/gateway/bot", { essential: true });
  assert.equal(fake.requests.length, 5);
  assert.equal(takeDiscordResponses().held, 3);
  // Nine minutes on, the count is the same: still held.
  t.mock.timers.tick(9 * 60_000);
  await assert.rejects(rest.get("/channels/1"), DiscordHeldError);
  // Past the window it has aged out.
  t.mock.timers.tick(60_000 + 10_000);
  await rest.post("/channels/1/messages", { body: {} });
  assert.equal(fake.requests.length, 6);
});

test("near a ceiling the bots with refusals of their own are held first, and the rest go on", async () => {
  for (let i = 0; i < NODE_INVALID_SOFT - OFFENDER_MIN; i++) noteDiscordResponse(403, null, "GET /channels/1");
  for (let i = 0; i < OFFENDER_MIN; i++) noteDiscordResponse(403, null, "GET /channels/1", "mochi1");
  for (let i = 0; i < OFFENDER_MIN - 1; i++) noteDiscordResponse(403, null, "GET /channels/1", "rex1");
  await assert.rejects(rest.get("/channels/1", { who: () => "mochi1" }), (error: unknown) => error instanceof DiscordHeldError && error.scope === "bot" && /refused 50 of this bot's/.test(error.message));
  await rest.get("/channels/1", { who: () => "rex1" });
  await rest.get("/channels/1");
  assert.equal(fake.requests.length, 2);
  assert.deepEqual(takeDiscordResponses().botHeld, 1);
});

test("the address's ceiling counts the other nodes: 7,000 with theirs holds every bot, and their count goes stale in 3 minutes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  setDiscordPeers(ADDRESS_INVALID_MAX - 1);
  await rest.get("/channels/1");
  noteDiscordResponse(403, null, "GET /channels/1");
  assert.equal(addressInvalid(), ADDRESS_INVALID_MAX);
  await assert.rejects(rest.get("/channels/1"), (error: unknown) => error instanceof DiscordHeldError && error.scope === "address");
  t.mock.timers.tick(3 * 60_000);
  assert.equal(addressInvalid(), 1);
  await rest.get("/channels/1");
  assert.equal(fake.requests.length, 2);
});

test("ctx.fetch to Discord's API counts as the bot's and is held with it; other hosts and Discord's CDN aren't", async () => {
  const port = new URL(fake.url).port;
  const outbound = new Outbound({ allowHttp: true, allow: ["127.0.0.1/32"], resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
  for (let i = 0; i < BOT_INVALID_MAX - 1; i++) noteDiscordResponse(403, null, "GET /channels/1", "mochi1");
  fake.handler = () => ({ status: 401, body: { message: "401: Unauthorized", code: 0 } });
  assert.equal((await outbound.fetch("mochi1", `http://discord.com:${port}/api/v10/users/@me`)).status, 401);
  const counted = takeDiscordResponses();
  assert.deepEqual([counted.unauthorized, counted.routes["ctx.fetch GET discord.com"]], [1, 1]);
  await assert.rejects(outbound.fetch("mochi1", `http://canary.discord.com:${port}/api/v10/users/@me`), /not sent: Discord refused 1000 of this bot's requests/);
  assert.equal(fake.requests.length, 1);
  fake.handler = () => undefined;
  await outbound.fetch("mochi1", `http://cdn.discordapp.com:${port}/avatars/1/2.png`);
  await outbound.fetch("mochi1", `http://example.com:${port}/`);
  await outbound.fetch("rex1", `http://discord.com:${port}/api/v10/invites/abc`);
  assert.equal(fake.requests.length, 4);
});

test("the other nodes on the address count: the minute flush reads theirs in its AZ, not its own, another AZ's or older ones; the watcher's finding turns critical", async () => {
  const minute = (node: string, az: string, invalid: number, ago = "1 minute") => db.query(
    "insert into ops_events (kind, detail, node, at) values ('discord_invalid_requests', $1, $2, now() - $3::interval)",
    [JSON.stringify({ az, invalid, unauthorized: 0, forbidden: invalid, limited: 0, routes: { "GET /channels/:id": invalid } }), node, ago]);
  await minute("n1", "us-west-2a", 5_000);
  await minute("n2", "us-west-2b", 5_000);
  await minute("n3", "us-west-2a", 5_000, "11 minutes");
  await minute("n2", "us-west-2a", ADDRESS_INVALID_MAX - 1);
  const log = mock.method(console, "log", () => {});
  try {
    await flushDiscordRequests(db, "n1", "us-west-2a");
    assert.equal(addressInvalid(), ADDRESS_INVALID_MAX - 1);
    await rest.get("/channels/1");
    fake.handler = hidden;
    await assert.rejects(rest.get("/channels/2"), DiscordApiError);
    await assert.rejects(rest.get("/channels/3"), DiscordHeldError);
    assert.equal(fake.requests.length, 2);
    await flushDiscordRequests(db, "n1", "us-west-2a");
  } finally { log.mock.restore(); }
  const found = (await detect(db)).find(finding => finding.key === "discord_invalid_requests:us-west-2a")!;
  assert.equal(found.severity, "critical");
  assert.match(found.summary, /: 12000 in 10 min, .*; the guard held back 1 request at a node's ceiling \(1500\) or the address's \(7000\): every bot's but interactions'$/);
  assert.equal((await detect(db)).find(finding => finding.key === "discord_invalid_requests:us-west-2b")!.severity, "warn");
});
