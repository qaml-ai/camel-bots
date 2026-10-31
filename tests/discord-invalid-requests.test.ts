// Discord's invalid requests, counted (src/discord/invalid-requests.ts) and only observed: what counts, a node's minute
// (flushDiscordRequests), and the watcher's discord_invalid_requests per AZ. Discord faked at its HTTP boundary; on Postgres.
import { test, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { DiscordApiError, DiscordRest, RateLimitedError } from "../src/discord/rest.ts";
import { takeDiscordResponses } from "../src/discord/invalid-requests.ts";
import { flushDiscordRequests } from "../src/ops/events.ts";
import { CHECK_CLASS, classOf, detect, fixFor } from "../src/ops/watcher.ts";
import { FakeRest } from "./discord/fakes.ts";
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
    routes: { "GET /channels/:id": 1, "POST /channels/:id/messages": 3 },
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
